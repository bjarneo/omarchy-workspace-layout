// Pure logic for the Workspace Layout plugin: the layout geometry, the config
// document, and the Lua that teaches Hyprland to tile the way the panel draws.
//
// Nothing in here imports QML or touches the filesystem, so `node --test`
// exercises the same code the panel runs. The geometry in `slotRects()` is
// mirrored by `LUA_RUNTIME` below; tests/model.test.js runs the real Lua
// through the `lua` interpreter and compares it rect for rect, which is what
// keeps the panel preview honest about what Hyprland will actually do.

// --------------------------------------------------------------- constants

// A slot narrower than this is a sliver nobody can use, and Hyprland's gaps
// and borders would eat most of it. Drags clamp here rather than at zero.
var MIN_WEIGHT = 5

// Past eight slots a ratio layout stops being a layout and starts being a
// grid; the panel offers `grid` for that case.
var MAX_SLOTS = 8

// What the plugin reads at most. The shell and Hyprland both hold the whole
// session, so no file and no reply may fill their memory. Each limit applies
// before the content is in memory.
var MAX_FILE_BYTES = 1024 * 1024
var MAX_REPLY_BYTES = 4 * 1024 * 1024
// Super+L writes one line of about 60 bytes to a file for each workspace. One
// scan reads 1 MiB at most.
var MAX_TOGGLE_BYTES = 4096
var MAX_TOGGLE_FILES = 256

// Cumulative divider positions that are worth landing exactly on. Thirds and
// the golden ratio are irrational in percent terms, so a free drag would
// otherwise settle on 33 or 62 and quietly stay wrong.
var SNAP_POINTS = [
  20, 25, 100 / 3, 37.5, 38.2, 40, 50,
  60, 61.8, 62.5, 200 / 3, 75, 80
]
var SNAP_TOLERANCE = 1.6

// ------------------------------------------------------------------ number

function isFiniteNumber(value) {
  var n = Number(value)
  return typeof n === "number" && isFinite(n)
}

function clamp(value, low, high) {
  if (!isFiniteNumber(value)) return low
  return Math.min(high, Math.max(low, Number(value)))
}

// Percentages are stored as floats but compared and displayed at 0.01
// resolution, so that `25 / 50 / 25` round-trips through a drag unchanged.
function round2(value) {
  return Math.round(Number(value) * 100) / 100
}

// ----------------------------------------------------------------- weights

// Weights are always stored normalized to sum to 100, so a weight *is* a
// percentage. Every entry point funnels through here, which means the panel
// never has to ask "relative to what?".
function normalizeWeights(weights, count) {
  var raw = []
  var i
  if (weights instanceof Array) {
    for (i = 0; i < weights.length; i++) {
      var n = Number(weights[i])
      raw.push(isFiniteNumber(n) && n > 0 ? n : MIN_WEIGHT)
    }
  }
  if (isFiniteNumber(count) && count > 0) {
    while (raw.length < count) raw.push(100 / count)
    raw = raw.slice(0, count)
  }
  if (raw.length === 0) return [100]
  if (raw.length > MAX_SLOTS) raw = raw.slice(0, MAX_SLOTS)

  var total = 0
  for (i = 0; i < raw.length; i++) total += raw[i]
  if (total <= 0) return evenWeights(raw.length)

  var scaled = []
  for (i = 0; i < raw.length; i++) scaled.push(round2(raw[i] * 100 / total))
  return repairSum(scaled)
}

// Rounding each weight independently can drift the sum off 100 by a few
// hundredths. Push the remainder into the widest slot, where it is invisible,
// instead of letting the drift accumulate across edits.
function repairSum(weights) {
  var out = weights.slice()
  var total = 0
  var widest = 0
  for (var i = 0; i < out.length; i++) {
    total += out[i]
    if (out[i] > out[widest]) widest = i
  }
  var drift = round2(100 - total)
  if (drift !== 0) out[widest] = round2(out[widest] + drift)
  return out
}

// Geometry normalization, as opposed to the storage normalization above: no
// rounding and no drift repair, because this has to agree with the Lua bit for
// bit. Rounding here is what would make the panel preview and the compositor
// disagree in the fourth decimal place.
function exactNormalize(weights) {
  var total = 0
  var i
  for (i = 0; i < weights.length; i++) total += weights[i]

  var out = []
  if (total <= 0) {
    for (i = 0; i < weights.length; i++) out.push(100 / weights.length)
    return out
  }
  for (i = 0; i < weights.length; i++) out.push(weights[i] * 100 / total)
  return out
}

// The order slots get filled in, as slot indices. Widest first, so the first
// window on a workspace lands in the layout's main area rather than in a
// 25% sliver at the edge — in a 25/50/25 that means the centre. Ties keep
// positional order, so an even split still fills left to right.
//
// Compared explicitly rather than leaning on a stable sort: Lua's table.sort
// is not stable, and this has to match the Lua exactly.
function fillOrder(weights) {
  var index = []
  for (var i = 0; i < weights.length; i++) index.push(i)
  index.sort(function(a, b) {
    if (weights[b] !== weights[a]) return weights[b] - weights[a]
    return a - b
  })
  return index
}

// The number of each place, in reading order: slot by slot, part by part, piece
// by piece. The first window takes place 1, and pins and catches name a place
// by its number.
//
// A layout that says nothing else counts from its widest slot. An edit of the
// shape then keeps the numbers that are there and stores them. If the numbers
// followed the widths, a divider that makes the other column the widest would
// make both windows trade sides in the middle of the drag.
function placeNumbers(spec) {
  return spec.numbers || defaultNumbers(spec.weights, spec.cells, spec.fill)
}

function defaultNumbers(weights, cells, fill) {
  var order = fillOrder(weights)
  if (fill === "order") order.sort(function(a, b) { return a - b })
  var first = []
  var next = 1
  for (var i = 0; i < order.length; i++) {
    first[order[i]] = next
    next += totalCells([cells[order[i]]])
  }
  var out = []
  for (var s = 0; s < weights.length; s++) {
    for (var p = 0; p < totalCells([cells[s]]); p++) out.push(first[s] + p)
  }
  return out
}

// Null for a list that does not name each place once, and for one that says
// what the layout does without it.
function normalizeNumbers(raw, weights, cells, fill) {
  var fallback = defaultNumbers(weights, cells, fill)
  if (!(raw instanceof Array) || raw.length !== fallback.length) return null
  var out = []
  for (var i = 0; i < raw.length; i++) {
    var number = Number(raw[i])
    if (number !== Math.round(number) || number < 1 || number > raw.length || out.indexOf(number) !== -1) return null
    out.push(number)
  }
  return out.join() === fallback.join() ? null : out
}

// Whether a layout should hold its slots in place when it is not full.
//
// A layout whose widest slots are all interior was drawn to put something in
// the middle — a 25/50/25, a 20/60/20. Rescaling that down to one window blows
// it up to fullscreen and down to two slides the main slot off to one side,
// which is the opposite of what it is for. A layout whose main slot is against
// an edge (60/40, golden) has no centre to lose, and an even split has no main
// slot at all, so both grow to fill the screen instead.
//
// Only the default: an explicit "hold" or "rescale" in the document wins.
function defaultUnderfill(weights) {
  if (!(weights instanceof Array) || weights.length < 3) return "rescale"

  var widest = weights[0]
  var i
  for (i = 1; i < weights.length; i++) if (weights[i] > widest) widest = weights[i]
  if (weights[0] === widest || weights[weights.length - 1] === widest) return "rescale"
  return "hold"
}

// How each slot is cut up across the layout's grain, as one list of weights
// per slot: `[100]` is a plain slot, `[50, 50]` a column split into an equal
// top and bottom, `[30, 70]` the same split dragged. In a rows layout the
// grain runs the other way and the parts sit side by side.
//
// The plain count is accepted as shorthand — `"cells": [1, 2]` is what a hand
// edit wants to write, and it means the same as `[[100], [50, 50]]`.
//
// Parallel to `weights`, and padded or trimmed to match it, so a hand-edit
// that adds a slot without adding a cell still opens. Capped on the total
// rather than per slot: a layout is at most MAX_SLOTS places to put a window,
// however they are arranged.
function normalizeCells(cells, slotCount) {
  var out = []
  var list = (cells instanceof Array) ? cells : []
  var total = 0
  for (var i = 0; i < slotCount; i++) {
    var parts = cellParts(list[i])
    // Every slot keeps at least one part, so a layout can always be drawn.
    var room = Math.max(1, MAX_SLOTS - total - (slotCount - i - 1))
    var kept = []
    var used = 0
    for (var j = 0; j < parts.length; j++) {
      var pieces = partPieces(parts[j])
      if (used + pieces > room) break
      kept.push(parts[j])
      used += pieces
    }
    if (kept.length === 0) kept = [100]
    out.push(balanceParts(kept))
    total += used > 0 ? used : 1
  }
  return out
}

// One slot's parts, from any of the three forms: a count, the cross weights
// themselves, or — for a part that is divided again along the grain — an
// object saying how wide it is and how it is cut.
//
//   2                          two equal parts
//   [30, 70]                   two parts, uneven
//   [50, { weight: 50, parts: [40, 60] }]
//                              two parts, the second cut into two columns
//
// That second cut is the third dimension of a layout that has no nesting
// beyond it: slots run one way, their parts the other, and a part's own parts
// the first way again. Deeper than that and the panel would be drawing a tree.
function cellParts(value) {
  if (value instanceof Array) {
    var out = []
    for (var i = 0; i < value.length && i < MAX_SLOTS; i++) out.push(normalizePart(value[i]))
    return out.length > 0 ? out : [100]
  }
  var count = Math.round(Number(value))
  if (!isFiniteNumber(count) || count < 1) count = 1
  if (count > MAX_SLOTS) count = MAX_SLOTS
  return evenWeights(count)
}

function normalizePart(value) {
  if (value && typeof value === "object" && value.parts instanceof Array) {
    var weight = Number(value.weight)
    var inner = []
    for (var i = 0; i < value.parts.length && i < MAX_SLOTS; i++) {
      var piece = Number(value.parts[i])
      inner.push(isFiniteNumber(piece) && piece > 0 ? piece : 1)
    }
    if (inner.length < 2) return isFiniteNumber(weight) && weight > 0 ? weight : 1
    return {
      weight: isFiniteNumber(weight) && weight > 0 ? weight : 1,
      parts: normalizeWeights(inner, inner.length)
    }
  }
  var plain = Number(value)
  return isFiniteNumber(plain) && plain > 0 ? plain : 1
}

// The cross-grain weight of a part, whichever form it is in.
function partWeight(part) {
  return (part && typeof part === "object") ? part.weight : part
}

// The row in which chips of these widths fit, one entry each: `x`, `width` and
// `row`. Each row reaches both edges, so the strip has no ragged side. A row of
// few chips does not: it grows by half at most, and a last row grows no more
// than the row above it.
function stripBoxes(widths, room, gap) {
  var rows = []
  var used = 0
  for (var i = 0; i < widths.length; i++) {
    var last = rows[rows.length - 1]
    if (!last || used + gap + widths[i] > room) {
      rows.push([widths[i]])
      used = widths[i]
    } else {
      last.push(widths[i])
      used += gap + widths[i]
    }
  }
  var out = []
  var stretch = 1.5
  for (var r = 0; r < rows.length; r++) {
    var sum = 0
    for (var s = 0; s < rows[r].length; s++) sum += rows[r][s]
    stretch = Math.min(stretch, (room - gap * (rows[r].length - 1)) / Math.max(1, sum))
    var x = 0
    for (var c = 0; c < rows[r].length; c++) {
      var end = x + rows[r][c] * stretch
      out.push({ x: Math.round(x), width: Math.round(end) - Math.round(x), row: r })
      x = end + gap
    }
  }
  return out
}

// The next stop of the keyboard cursor. A zone is a grid of `count` stops with
// `columns` in a row. Above its first row and below its last one, the cursor
// goes to the nearest zone that has stops, at about the same place from left to
// right. Null when the cursor is in no zone.
function movedCursor(zones, zone, index, dx, dy) {
  var list = zones.filter(function(each) { return each.count > 0 })
  var at = -1
  for (var i = 0; i < list.length; i++) if (list[i].key === zone) at = i
  if (at === -1) return null
  var here = list[at]
  var columns = clamp(here.columns, 1, here.count)
  var spot = clamp(index, 0, here.count - 1)
  // Left and right have nowhere to go in a list.
  if (dy === 0) return { zone: here.key, index: columns === 1 ? spot : clamp(spot + dx, 0, here.count - 1) }

  var row = Math.floor(spot / columns) + dy
  var column = spot % columns
  if (row >= 0 && row <= Math.floor((here.count - 1) / columns)) {
    return { zone: here.key, index: Math.min(here.count - 1, row * columns + column) }
  }
  var next = list[at + dy]
  if (!next) return { zone: here.key, index: spot }
  if (next.entry !== undefined) return { zone: next.key, index: next.entry }
  var across = clamp(next.columns, 1, next.count)
  var share = columns > 1 ? column / (columns - 1) : 0
  var nextRow = dy > 0 ? 0 : Math.floor((next.count - 1) / across)
  return { zone: next.key, index: Math.min(next.count - 1, nextRow * across + Math.round(share * (across - 1))) }
}

// How a part is cut along the grain, or [] for a part that is not.
function partSplit(part) {
  return (part && typeof part === "object" && part.parts instanceof Array) ? part.parts : []
}

// How many places a part is worth.
function partPieces(part) {
  var split = partSplit(part)
  return split.length > 1 ? split.length : 1
}

// Normalize the cross weights of a slot's parts to sum to 100, leaving each
// part's own cut alone.
function balanceParts(parts) {
  var weights = []
  var i
  for (i = 0; i < parts.length; i++) weights.push(partWeight(parts[i]))
  weights = normalizeWeights(weights, weights.length)
  var out = []
  for (i = 0; i < parts.length; i++) {
    var split = partSplit(parts[i])
    out.push(split.length > 1 ? { weight: weights[i], parts: split } : weights[i])
  }
  return out
}

// How many places a layout offers, counting every part of every slot.
function totalCells(cells) {
  var total = 0
  for (var i = 0; i < cells.length; i++) {
    for (var j = 0; j < cells[i].length; j++) total += partPieces(cells[i][j])
  }
  return total
}

// The parts of one slot, evened out — what a fresh split gives, and what
// overflow stacking falls back to when it adds parts to a slot that had a
// ratio drawn for a smaller number of them.
//
// Built directly rather than through evenWeights, which caps at MAX_SLOTS:
// that cap is about how many places a layout may be *drawn* with, and a stack
// of eleven windows in one slot is eleven parts whatever the cap says.
function evenCell(count) {
  var n = Math.max(1, Math.round(Number(count)))
  var out = []
  for (var i = 0; i < n; i++) out.push(100 / n)
  return out
}

function evenWeights(count) {
  var n = Math.max(1, Math.min(MAX_SLOTS, Math.round(Number(count) || 1)))
  var out = []
  for (var i = 0; i < n; i++) out.push(round2(100 / n))
  return repairSum(out)
}

// Every size of a shape evened out, with all of its places kept.
function shapeEven(weights, cells) {
  var w = normalizeWeights(weights)
  var c = normalizeCells(cells, w.length)
  var even = []
  for (var i = 0; i < c.length; i++) {
    var parts = evenCell(c[i].length)
    for (var j = 0; j < parts.length; j++) {
      var pieces = partSplit(c[i][j]).length
      if (pieces > 1) parts[j] = { weight: parts[j], parts: evenCell(pieces) }
    }
    even.push(parts)
  }
  return { weights: evenWeights(w.length), cells: normalizeCells(even, w.length) }
}

// What is drawn and what is stored are the same thing until "extra → new
// slots" appends places: those take room from everything else, so every stored
// edge lands somewhere else on screen. The appended slots scale the rest
// uniformly, so one factor converts between the two — drawn = stored × scale.
//
// Without it the divider handle floats away from the seam it belongs to: a
// 70/30 with a third window draws its edge at 53.8% while the handle sits at
// 70%, and dragging moves the seam by some other amount again.
function dividerScale(layout, windowCount) {
  var spec = normalizeLayout(layout)
  if (spec.kind === "grid" || spec.overflow !== "extend") return 1
  var n = Math.max(0, Math.round(Number(windowCount) || 0))
  var base = totalCells(spec.cells)
  if (n <= base) return 1
  var extra = (n - base) * spec.weights[spec.weights.length - 1]
  if (extra <= 0) return 1
  return 100 / (100 + extra)
}

// Cumulative edges between slots — what the user actually grabs in the canvas.
// A layout with k slots has k-1 dividers.
function dividerPositions(weights) {
  var w = normalizeWeights(weights)
  var out = []
  var running = 0
  for (var i = 0; i < w.length - 1; i++) {
    running += w[i]
    out.push(round2(running))
  }
  return out
}

// Snap to the *nearest* candidate, not the first one in range: 61.2 sits
// inside the tolerance of both 60 and 61.8, and the golden ratio is the one
// the user was reaching for.
function snapPosition(position, enabled, tolerance) {
  if (enabled === false) return position

  var best = position
  var bestDistance = tolerance > 0 ? tolerance : SNAP_TOLERANCE
  for (var i = 0; i < SNAP_POINTS.length; i++) {
    var distance = Math.abs(position - SNAP_POINTS[i])
    if (distance <= bestDistance) {
      bestDistance = distance
      best = SNAP_POINTS[i]
    }
  }
  return best
}

// Move one divider to an absolute position, leaving every other divider where
// it is. Only the two slots either side of the divider change, which is what
// makes dragging feel local rather than like re-solving the whole row.
function setDivider(weights, index, position, options) {
  var w = normalizeWeights(weights)
  if (index < 0 || index >= w.length - 1) return w

  var opts = options || {}
  var edges = dividerPositions(w)
  var lower = (index === 0 ? 0 : edges[index - 1]) + MIN_WEIGHT
  var upper = (index === edges.length - 1 ? 100 : edges[index + 1]) - MIN_WEIGHT

  var target = snapPosition(Number(position), opts.snap)
  target = clamp(target, lower, Math.max(lower, upper))

  var previous = index === 0 ? 0 : edges[index - 1]
  var next = index === edges.length - 1 ? 100 : edges[index + 1]

  var out = w.slice()
  out[index] = round2(target - previous)
  out[index + 1] = round2(next - target)
  return repairSum(out)
}

// Give the layout enough places for the windows that are actually open, the
// way its own overflow rule would have drawn them — but written down.
//
// Overflow is a drawing rule: five windows in a three-place layout are shown
// stacked, and the moment one closes the stack is gone. That is fine for a
// layout you are not looking at, and wrong for one you are arranging: the
// extra windows have no place to be pinned to, no divider to drag, and no
// memory of where you put them. Working from the panel, they become places.
function growForCount(weights, cells, overflow, count) {
  var w = normalizeWeights(weights)
  var c = normalizeCells(cells, w.length)
  var n = Math.round(Number(count))
  var places = totalCells(c)
  if (!isFiniteNumber(n) || n <= places || places >= MAX_SLOTS) return { weights: w, cells: c }
  var extra = Math.min(n, MAX_SLOTS) - places

  if (overflow === "extend") {
    // New slots as wide as the last, which is what "extra → new slots" drew.
    var out = w.slice()
    var parts = c.slice()
    for (var i = 0; i < extra; i++) {
      out.push(w[w.length - 1])
      parts.push([100])
    }
    return { weights: normalizeWeights(out, out.length), cells: normalizeCells(parts, out.length) }
  }

  // Stacked into one slot, evenly, exactly as it was being drawn.
  var at = overflow === "first" ? 0 : c.length - 1
  var grown = c.slice()
  grown[at] = evenCell(grown[at].length + extra)
  return { weights: w, cells: grown }
}

// Drag of the divider inside a divided part: its pieces, replaced wholesale.
// The part keeps its band across the grain; only the split along it moves.
function shapeSetPiece(weights, cells, index, part, pieces) {
  var w = normalizeWeights(weights)
  var c = normalizeCells(cells, w.length)
  var at = Math.round(Number(index))
  var which = Math.round(Number(part))
  if (!isFiniteNumber(at) || at < 0 || at >= c.length) return { weights: w, cells: c }
  if (!isFiniteNumber(which) || which < 0 || which >= c[at].length) return { weights: w, cells: c }
  var given = (pieces instanceof Array) ? pieces.length : 0
  if (given < 2) return { weights: w, cells: c }
  if (totalCells(c) - partPieces(c[at][which]) + given > MAX_SLOTS) return { weights: w, cells: c }

  var out = c.slice()
  var parts = out[at].slice()
  parts[which] = {
    weight: partWeight(parts[which]),
    parts: normalizeWeights(pieces, given)
  }
  out[at] = parts
  return { weights: w, cells: out }
}

// Back to one place: the slot keeps its width and stops being cut up.
// Drag of a cross-grain divider: one slot's parts, replaced wholesale. The
// panel hands over what `setDivider` produced, so the maths that moves a
// divider is the same on both axes.
//
// The part count may differ from what is stored, and that is the point: a slot
// showing three windows because overflow stacked them there has no ratio to
// drag — dragging its divider is how you say "these are places now", and the
// stack becomes a split the layout remembers.
function shapeSetCell(weights, cells, index, parts) {
  var w = normalizeWeights(weights)
  var c = normalizeCells(cells, w.length)
  var at = Math.round(Number(index))
  if (!isFiniteNumber(at) || at < 0 || at >= c.length) return { weights: w, cells: c }
  var given = (parts instanceof Array) ? parts.length : 0
  if (given < 1) return { weights: w, cells: c }
  // Materialising a stack must still respect the ceiling on places.
  if (totalCells(c) - c[at].length + given > MAX_SLOTS) return { weights: w, cells: c }
  var previous = c[at]
  var next = normalizeWeights(parts, given)
  var built = []
  for (var i = 0; i < given; i++) {
    // A drag moves the bands; it must not flatten a part that is divided
    // again inside. Only a changing part count — a stack being written down —
    // starts from plain parts.
    var keep = given === previous.length ? partSplit(previous[i]) : []
    built.push(keep.length > 1 ? { weight: next[i], parts: keep } : next[i])
  }
  var out = c.slice()
  out[at] = built
  return { weights: w, cells: out }
}

// ---------------------------------------------------------------- geometry

// Where each window goes, in 0..1 fractions of the workspace's usable area.
// Returned in window order: element i is for the i-th window Hyprland hands
// the layout. Mirrored exactly by `wsl_rects` in LUA_RUNTIME.
function slotRects(layout, windowCount) {
  var n = Math.max(0, Math.round(Number(windowCount) || 0))
  if (n === 0) return []

  var spec = normalizeLayout(layout)
  if (spec.kind === "grid") return gridRects(spec, n)
  return ratioRects(spec, n)
}

function ratioRects(spec, n) {
  return ratioCells(spec, n).rects
}

// Which slot of the *layout* each rect belongs to, 0-based and counted by
// position on screen rather than by number. The canvas needs it to act on
// the tile the user clicked: splitting the middle third means splitting
// `weights[1]`, whatever the number of that place is.
function rectSlotPositions(layout, windowCount) {
  var n = Math.max(0, Math.round(Number(windowCount) || 0))
  if (n === 0) return []
  var spec = normalizeLayout(layout)
  if (spec.kind === "grid") {
    var out = []
    for (var i = 0; i < n; i++) out.push(i)
    return out
  }
  return ratioCells(spec, n).slots
}

// What each drawn place *is*: which slot, which of its parts, and which piece
// of that part. Taken from the same pass that draws the rectangles, so the two
// can never drift apart — everything that edits a place goes through this
// rather than re-deriving the order.
function placeAddresses(layout, windowCount) {
  var spec = normalizeLayout(layout)
  var n = Math.max(0, Math.round(Number(windowCount) || 0))
  if (n === 0 || spec.kind === "grid") return []
  return ratioCells(spec, n).addresses
}

function ratioCells(spec, n) {
  var weights = spec.weights
  var counts = spec.cells
  var k = weights.length
  var i, s

  // One entry per slot that is drawn, from left to right: its main-axis weight,
  // how it is cut into parts across the grain, where it sits in the layout as
  // written (a rescale drops slots, so the index here is not the index into
  // `weights`), and the numbers of its places.
  var primary = []
  var subs = []
  var primaryPos = []
  var labels = []
  function draw(weight, parts, position, own) {
    primary.push(weight)
    subs.push(parts)
    primaryPos.push(position)
    labels.push(own)
  }

  var numbers = placeNumbers(spec)
  var base = numbers.length
  // Hold: every slot keeps the position it would have when full, and the places
  // without a window in them stay empty. This is what keeps a centred layout
  // centred — rescaling a 25/50/25 down to one window would blow it up to
  // fullscreen, and down to two would slide the main slot off to one side,
  // which is the opposite of what the layout was drawn for.
  //
  // Rescale: keep the places with the lowest numbers and grow them to fill the
  // screen, so a lone window gets the main area instead of the leftmost sliver.
  // A layout with a split slot was drawn in two dimensions, and there is no
  // sensible way to grow one: it would have to decide whether a missing window
  // widens its column or gives its half to its neighbour. It holds.
  var rescale = n < base && spec.underfill === "rescale" && base === k
  var next = 0
  for (i = 0; i < k; i++) {
    var own = numbers.slice(next, next + totalCells([counts[i]]))
    next += own.length
    if (!rescale || own[0] <= n) draw(weights[i], counts[i], i, own)
  }

  // The windows past the last place come after it, so the ones that are open
  // stay where they are when one more arrives.
  var extra = []
  for (i = base + 1; i <= n; i++) extra.push(i)
  if (spec.overflow === "extend") {
    // New slots inherit the last slot's width, so a main/stack layout grows
    // its stack instead of squeezing the main window.
    for (i = 0; i < extra.length; i++) draw(weights[k - 1], [100], k + i, [extra[i]])
  } else if (extra.length > 0) {
    // They stack into one slot, which simply means that slot is cut into more
    // parts. A ratio drawn for two parts says nothing about how four should
    // sit, so the stack shares the slot evenly.
    var stackAt = spec.overflow === "first" ? 0 : k - 1
    labels[stackAt] = labels[stackAt].concat(extra)
    subs[stackAt] = evenCell(labels[stackAt].length)
  }

  primary = exactNormalize(primary)

  // Cells in positional order — reading order on screen. A slot cut in two
  // gives two cells side by side across the grain; the overflow slot is the
  // same thing with a count that grows as windows arrive.
  var cells = []
  var offset = 0
  for (var slot = 0; slot < primary.length; slot++) {
    var size = primary[slot] / 100
    if (slot === primary.length - 1) size = 1 - offset  // absorb rounding drift
    var list = subs[slot]
    var weights = []
    for (s = 0; s < list.length; s++) weights.push(partWeight(list[s]))
    var parts = exactNormalize(weights)
    var crossed = 0
    var seen = 0
    for (s = 0; s < parts.length; s++) {
      var subSize = parts[s] / 100
      if (s === parts.length - 1) subSize = 1 - crossed  // absorb rounding drift
      var split = partSplit(list[s])
      if (split.length > 1) {
        // The part is cut again, back along the grain: same band across, and
        // the slot's own width divided between the pieces.
        var inner = exactNormalize(split)
        var run = 0
        for (var q = 0; q < inner.length; q++) {
          var innerSize = size * inner[q] / 100
          if (q === inner.length - 1) innerSize = size - run
          cells.push({
            number: labels[slot][seen++],
            rect: orient(spec.orientation, offset + run, innerSize, crossed, subSize),
            address: { slot: primaryPos[slot], part: s, piece: q }
          })
          run += innerSize
        }
      } else {
        cells.push({
          number: labels[slot][seen++],
          rect: orient(spec.orientation, offset, size, crossed, subSize),
          address: { slot: primaryPos[slot], part: s, piece: 0 }
        })
      }
      crossed += subSize
    }
    offset += size
  }

  // Element i is the place of window i + 1. Under "hold" there are more places
  // than windows, and the empty ones are the last because of their numbers.
  cells.sort(function(a, b) { return a.number - b.number })
  cells = cells.slice(0, n)
  return {
    rects: cells.map(function(cell) { return cell.rect }),
    slots: cells.map(function(cell) { return cell.address.slot }),
    addresses: cells.map(function(cell) { return cell.address })
  }
}

// A ratio layout is one-dimensional; `orientation` decides whether that
// dimension is x or y. Splitting the two apart here means the stacking,
// overflow, and drag code never has to branch on it.
function orient(orientation, mainOffset, mainSize, crossOffset, crossSize) {
  if (orientation === "rows") {
    return { x: crossOffset, y: mainOffset, w: crossSize, h: mainSize }
  }
  return { x: mainOffset, y: crossOffset, w: mainSize, h: crossSize }
}

// A short final row stretches to fill the width rather than leaving a ragged
// edge — five windows in a 3-wide grid read better as 3 + 2 than 3 + 2 + hole.
function gridRects(spec, n) {
  var columns = spec.gridColumns > 0
    ? Math.min(spec.gridColumns, n)
    : Math.ceil(Math.sqrt(n))
  var rows = Math.ceil(n / columns)

  var rects = []
  for (var row = 0; row < rows; row++) {
    var first = row * columns
    var inRow = Math.min(columns, n - first)
    for (var col = 0; col < inRow; col++) {
      rects.push({
        x: col / inRow,
        y: row / rows,
        w: (col === inRow - 1 ? 1 : (col + 1) / inRow) - col / inRow,
        h: (row === rows - 1 ? 1 : (row + 1) / rows) - row / rows
      })
    }
  }
  return rects
}

// ------------------------------------------------------------------ layout

// Names are user text that ends up inside a Lua comment in the generated file
// and inside tooltips. A newline would end the comment early and turn the rest
// of the name into code, so collapse every control character to a space.
function sanitizeName(value, fallback) {
  var name = String(value === undefined || value === null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^ +| +$/g, "")
    .slice(0, 40)
    .replace(/ +$/, "")
  return name.length > 0 ? name : fallback
}

function slugify(name) {
  var slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
  return slug.length > 0 ? slug : "layout"
}

function uniqueLayoutId(config, base) {
  var slug = slugify(base)
  var taken = {}
  var layouts = (config && config.layouts instanceof Array) ? config.layouts : []
  for (var i = 0; i < layouts.length; i++) taken[String(layouts[i].id)] = true
  if (!taken[slug]) return slug
  var suffix = 2
  while (taken[slug + "-" + suffix]) suffix++
  return slug + "-" + suffix
}

// A fresh id for a layout nobody named: `custom-3f9a`. Random rather than
// counted because a fork happens mid-drag and the count would have to be
// recomputed against a document that is changing under it; the name is what
// the user reads, and that is theirs to change afterwards.
function customLayoutId(config) {
  for (var attempt = 0; attempt < 50; attempt++) {
    var suffix = Math.random().toString(36).slice(2, 6)
    if (suffix.length !== 4) continue
    var id = "custom-" + suffix
    if (!findLayout(config, id)) return id
  }
  return uniqueLayoutId(config, "custom")
}

// Layout names are not keys, but two cards both reading "Custom" are two cards
// you cannot tell apart.
function uniqueLayoutName(config, base) {
  var name = sanitizeName(base, "Custom")
  var layouts = (config && config.layouts instanceof Array) ? config.layouts : []
  var taken = {}
  for (var i = 0; i < layouts.length; i++) taken[String(layouts[i].name)] = true
  if (!taken[name]) return name
  var suffix = 2
  while (taken[name + " " + suffix]) suffix++
  return name + " " + suffix
}

function normalizeLayout(raw) {
  var input = (raw && typeof raw === "object") ? raw : {}
  var kind = input.kind === "tabbed" ? "tabbed" : (input.kind === "grid" ? "grid" : "ratio")
  var orientation = input.orientation === "rows" ? "rows" : "columns"
  var overflow = kind !== "tabbed" && (input.overflow === "first" || input.overflow === "extend")
    ? input.overflow : "last"
  var fill = input.fill === "order" ? "order" : "largest"
  var weights = kind === "tabbed" ? [100] : normalizeWeights(input.weights)
  var cells = kind === "tabbed" ? [[100]] : normalizeCells(input.cells, weights.length)
  var underfill = input.underfill === "hold" || input.underfill === "rescale"
    ? input.underfill
    : defaultUnderfill(weights)

  var numbers = kind === "ratio" ? normalizeNumbers(input.numbers, weights, cells, fill) : null

  var out = {
    id: slugify(input.id || input.name || "layout"),
    name: sanitizeName(input.name || input.id, "Layout"),
    kind: kind,
    orientation: orientation,
    overflow: overflow,
    fill: fill,
    underfill: underfill,
    weights: weights,
    cells: cells,
    gridColumns: clamp(Math.round(Number(input.gridColumns) || 0), 0, MAX_SLOTS)
  }
  if (numbers !== null) out.numbers = numbers
  return out
}

// "25 / 50 / 25" — the layout's shape as a line of text, for tooltips and the
// layout list where drawing a thumbnail would be too much.
function describeLayout(layout) {
  var spec = normalizeLayout(layout)
  if (spec.kind === "tabbed") return "one tab group"
  if (spec.kind === "grid") {
    return spec.gridColumns > 0 ? spec.gridColumns + "-column grid" : "auto grid"
  }
  var parts = []
  for (var i = 0; i < spec.weights.length; i++) {
    // A split slot reads as "50×2": half the screen, holding two windows.
    var piece = formatWeight(spec.weights[i])
    if (spec.cells[i].length > 1) piece += "\u00d7" + spec.cells[i].length
    parts.push(piece)
  }
  return parts.join(" / ") + (spec.orientation === "rows" ? "  (rows)" : "")
}

function formatWeight(weight) {
  var n = Number(weight)
  var rounded = Math.round(n)
  return Math.abs(n - rounded) < 0.5 ? String(rounded) : n.toFixed(1)
}

// ----------------------------------------------------------------- presets

// The starting library. Every one of these is a plain layout document, so a
// preset the user tweaks is indistinguishable from one they built themselves.
var PRESETS = [
  { id: "even", name: "Even", kind: "ratio", orientation: "columns", overflow: "extend", weights: [50, 50] },
  { id: "focus", name: "Focus", kind: "ratio", orientation: "columns", overflow: "last", weights: [25, 50, 25] },
  { id: "main", name: "Main", kind: "ratio", orientation: "columns", overflow: "last", weights: [60, 40] },
  { id: "main-right", name: "Main right", kind: "ratio", orientation: "columns", overflow: "first", weights: [40, 60] },
  { id: "golden", name: "Golden", kind: "ratio", orientation: "columns", overflow: "last", weights: [61.8, 38.2] },
  { id: "thirds", name: "Thirds", kind: "ratio", orientation: "columns", overflow: "extend", weights: [100 / 3, 100 / 3, 100 / 3] },
  { id: "wide-centre", name: "Wide centre", kind: "ratio", orientation: "columns", overflow: "last", weights: [20, 60, 20] },
  { id: "stacked", name: "Stacked", kind: "ratio", orientation: "rows", overflow: "last", weights: [50, 50] },
  { id: "grid", name: "Grid", kind: "grid", orientation: "columns", overflow: "last", weights: [50, 50], gridColumns: 0 },
  { id: "tabbed", name: "Tabbed", kind: "tabbed", weights: [100] }
]

// Whether a layout is one of the shipped ones. Editing one starts a copy
// instead of rewriting it: the presets are a library to reach for, and
// changing "Even" the first time a divider moves takes that away — on every
// workspace using it, at that.
//
// By id, not by content. Comparing shapes sounds cleverer — "it has already
// been changed, so it is yours now" — but it means a preset you edited last
// week is quietly no longer a preset, and the next drag rewrites it. Shipped
// is shipped.
function isPreset(id) {
  var slug = slugify(id)
  for (var i = 0; i < PRESETS.length; i++) {
    if (slugify(PRESETS[i].id) === slug) return true
  }
  return false
}

function presets() {
  var out = []
  for (var i = 0; i < PRESETS.length; i++) out.push(normalizeLayout(PRESETS[i]))
  return out
}

// ------------------------------------------------------------------ config

// Layout ids that mean "hand this workspace back to Hyprland".
var BUILTIN_LAYOUTS = ["dwindle", "master", "scrolling", "monocle"]

// The choice to have no layout from this plugin. The workspace keeps what
// Hyprland and Omarchy give it, and the generated file has no rule for it.
var UNMANAGED = "hyprland"

function isBuiltin(id) {
  return BUILTIN_LAYOUTS.indexOf(String(id)) !== -1
}

// Every value a workspace, a monitor or a profile can point at besides a layout
// from the library.
function isReservedLayout(id) {
  return String(id) === UNMANAGED || isBuiltin(id)
}

// Everything that a workspace can use, in the order in which the panel and the
// `layouts` command show it. The `thumb` of the first entries is a picture of
// how Hyprland tiles, not a layout that a person can edit.
var LIBRARY_HEAD = [
  { id: UNMANAGED, name: "Omarchy", thumb: null, note: "Omarchy decides. Super + L changes the layout." },
  { id: "dwindle", name: "Dwindle", note: "Hyprland: a new window splits the one before it.",
    thumb: { weights: [50, 50], cells: [[100], [50, { weight: 50, parts: [50, 50] }]] } },
  { id: "master", name: "Master", note: "Hyprland: one main window, and a stack beside it.",
    thumb: { weights: [56, 44], cells: [[100], [50, 50]] } },
  { id: "scrolling", name: "Scroll", note: "Hyprland: a row of columns that is wider than the screen.",
    thumb: { weights: [42, 42, 16] } },
  { id: "monocle", name: "Monocle", note: "Hyprland: one window at a time, on the full workspace.",
    thumb: { weights: [100] } }
]

function layoutLibrary(config) {
  var out = []
  var i
  for (i = 0; i < LIBRARY_HEAD.length; i++) {
    var head = LIBRARY_HEAD[i]
    out.push({ id: head.id, name: head.name, builtin: true, thumb: head.thumb, note: head.note })
  }
  var layouts = (config && config.layouts instanceof Array) ? config.layouts : []
  for (i = 0; i < layouts.length; i++) {
    out.push({ id: layouts[i].id, name: layouts[i].name, builtin: false, thumb: layouts[i],
      note: layouts[i].name + ": " + describeLayout(layouts[i]) })
  }
  return out
}

// A fresh document claims nothing. An install changes how a workspace tiles
// when the user picks a layout for it, and not before.
function defaultConfig() {
  return normalizeConfig({
    version: CONFIG_VERSION,
    activeProfile: "default",
    profiles: [{ name: "default", fallback: UNMANAGED, assignments: {} }],
    layouts: presets()
  })
}

var CONFIG_VERSION = 2

// Version 1 had no word for a workspace that this plugin leaves alone. Each
// document it saved had "dwindle" as the default, and that replaced the default
// layout of Omarchy on every workspace. A pick for all workspaces also set
// `manageNamed`, so a default without that mark was never a pick.
//
// It did not know the monocle layout or the tabbed one either, so a layout of the
// user can have one of these ids. That layout gets another one, and keeps its
// places. Then the library gets the tabbed layout, one time: a user can delete it.
function upgradedConfig(input) {
  var out = JSON.parse(JSON.stringify(input))
  var layouts = out.layouts instanceof Array ? out.layouts : []
  var ids = {}
  ;["monocle", "tabbed"].forEach(function(id) {
    layouts.forEach(function(layout) {
      if (!layout || layout.kind === "tabbed" || slugify(layout.id || layout.name || "") !== id) return
      if (!ids[id]) ids[id] = uniqueLayoutId(out, id + "-custom")
      layout.id = ids[id]
    })
  })
  var moved = function(value) { return ids.hasOwnProperty(value) ? ids[value] : value }
  var profiles = out.profiles instanceof Array ? out.profiles : []
  profiles.forEach(function(profile) {
    if (!profile || typeof profile !== "object") return
    if (profile.fallback === "dwindle" && profile.manageNamed !== true) profile.fallback = UNMANAGED
    profile.fallback = moved(profile.fallback)
    ;[profile.assignments, profile.monitors].forEach(function(map) {
      for (var key in (map || {})) map[key] = moved(map[key])
    })
    for (var id in ids) {
      if (!profile.catches || !profile.catches[id]) continue
      profile.catches[ids[id]] = profile.catches[id]
      delete profile.catches[id]
    }
  })
  var tabbed = layouts.some(function(layout) { return layout && layout.kind === "tabbed" })
  if (layouts.length > 0 && !tabbed) layouts.push({ id: "tabbed", name: "Tabbed", kind: "tabbed" })
  return out
}

function normalizeConfig(raw) {
  var input = (raw && typeof raw === "object") ? raw : {}
  if (Number(input.version) === 1) input = upgradedConfig(input)

  var layouts = []
  var seen = {}
  var rawLayouts = (input.layouts instanceof Array) ? input.layouts : []
  for (var i = 0; i < rawLayouts.length; i++) {
    var layout = normalizeLayout(rawLayouts[i])
    if (seen[layout.id] || isReservedLayout(layout.id)) continue
    seen[layout.id] = true
    layouts.push(layout)
  }
  if (layouts.length === 0) layouts = presets()

  var profiles = []
  var profileNames = {}
  var rawProfiles = (input.profiles instanceof Array) ? input.profiles : []
  for (i = 0; i < rawProfiles.length; i++) {
    var profile = normalizeProfile(rawProfiles[i], layouts)
    if (profileNames[profile.name]) continue
    profileNames[profile.name] = true
    profiles.push(profile)
  }
  if (profiles.length === 0) {
    profiles = [normalizeProfile({ name: "default" }, layouts)]
  }

  var active = String(input.activeProfile || "")
  if (!profileNames[active]) active = profiles[0].name

  return {
    version: CONFIG_VERSION,
    activeProfile: active,
    bindings: input.bindings === true,
    profiles: profiles,
    layouts: layouts
  }
}

function normalizeProfile(raw, layouts) {
  var input = (raw && typeof raw === "object") ? raw : {}
  var known = {}
  for (var i = 0; i < layouts.length; i++) known[layouts[i].id] = true

  var assignments = {}
  var rawAssignments = (input.assignments && typeof input.assignments === "object")
    ? input.assignments : {}
  for (var key in rawAssignments) {
    var workspace = normalizeWorkspaceKey(key)
    if (workspace === null) continue
    var value = String(rawAssignments[key])
    // A layout that was deleted out from under a profile silently reverts to
    // the fallback rather than pinning the workspace to a layout that is gone.
    if (!known[value] && !isReservedLayout(value)) continue
    assignments[workspace] = value
  }

  // Keyed by the app rather than by the workspace, so an app can only ever be
  // pinned in one place: re-pinning it somewhere else overwrites the entry
  // instead of leaving two rules fighting over the same window.
  //
  // A value may be the workspace on its own — `"firefox": "3"` is the whole
  // pin, and the friendliest thing to type by hand — or an object that also
  // names a slot.
  var pins = {}
  var rawPins = (input.pins && typeof input.pins === "object") ? input.pins : {}
  for (var app in rawPins) {
    var match = normalizeAppMatch(app)
    if (match === null) continue
    var pin = normalizePin(rawPins[app])
    if (pin === null) continue
    if (pin.group && slotKeys(match).length === 0) {
      var ungrouped = JSON.parse(JSON.stringify(rawPins[app]))
      delete ungrouped.group
      pin = normalizePin(ungrouped)
    }
    pins[match] = pin
  }

  // A layout per monitor, between the per-workspace exceptions and the
  // profile's own default: a laptop panel and a 34" ultrawide rarely want the
  // same split, and workspaces move between them.
  var monitors = {}
  var rawMonitors = (input.monitors && typeof input.monitors === "object") ? input.monitors : {}
  for (var screen in rawMonitors) {
    var monitor = normalizeMonitorName(screen)
    if (monitor === null) continue
    var chosen = String(rawMonitors[screen])
    if (!known[chosen] && !isReservedLayout(chosen)) continue
    monitors[monitor] = chosen
  }

  var fallback = String(input.fallback || UNMANAGED)
  if (!known[fallback] && !isReservedLayout(fallback)) fallback = UNMANAGED

  return {
    name: sanitizeName(input.name, "default"),
    fallback: fallback,
    assignments: assignments,
    monitors: monitors,
    pins: pins,
    catches: normalizeCatches(input.catches, known),
    autostart: normalizeAutostart(input.autostart),
    followLaunch: input.followLaunch === true,
    manageNamed: input.manageNamed === true
      || (input.manageNamed === undefined && fallback !== "dwindle" && fallback !== UNMANAGED)
  }
}

// Monitor names come from Hyprland (`eDP-1`, `DP-2`) and are only ever used as
// a key, so this just refuses the ones that would corrupt the document.
function normalizeMonitorName(value) {
  var text = String(value === undefined || value === null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
  if (text.length === 0) return null
  return text.slice(0, 64)
}

// The selector of a workspace: its number, or `name:` and the name that rules
// and dispatchers accept. Takes a stored key, or a live workspace as hyprctl or
// Quickshell describes it.
//
// Hyprland 0.57 gives a named workspace no id. Its `address` is the selector,
// and it stays the same when a rename changes `name`. Two workspaces can then
// show the same name. Older releases have no address. There the id is negative
// and `name` is the selector.
function normalizeWorkspaceKey(value) {
  var object = value && typeof value === "object" ? value : null
  if (object) {
    if (object.special === true || object.type === "special") return null
    var id = object.id === null || object.id === undefined ? NaN : Number(object.id)
    if (isFiniteNumber(id) && id >= 0) {
      value = id
    } else {
      var address = String(object.address === undefined || object.address === null ? "" : object.address)
      // Quickshell adds a workspace before it knows more than its name. That
      // name is not a selector yet: workspace 1 would read as `name:1`.
      if (id === -1 && address === "") return null
      var selector = address !== "" ? address
        : String(object.name === undefined || object.name === null ? "" : object.name)
      if (/[\u0000-\u001f\u007f]/.test(selector)) return null
      selector = selector.trim()
      if (selector.length === 0 || selector === "special" || /^special:/.test(selector)) return null
      value = "name:" + selector
    }
  }

  if (typeof value === "number") {
    if (!isFiniteNumber(value) || Math.round(value) !== value) return null
    return normalizeWorkspaceId(value)
  }

  var text = String(value === undefined || value === null ? "" : value)
  if (/[\u0000-\u001f\u007f]/.test(text)) return null
  text = text.trim()
  var named = text.indexOf("name:") === 0
  if (named) text = text.slice(5).trim()
  if (text.length === 0 || text === "special" || /^special:/.test(text)) return null
  if (named) return "name:" + text
  if (/^[+-]?[0-9]+$/.test(text)) return normalizeWorkspaceId(text)
  return "name:" + text
}

function workspaceKey(value) {
  return normalizeWorkspaceKey(value)
}

// The name Hyprland shows for each live named workspace, by key. After a rename
// it differs from the selector, and the shown name is the one people know.
function workspaceShownNames(workspaces) {
  var list = workspaces && typeof workspaces.length === "number" ? workspaces : []
  var out = {}
  for (var i = 0; i < list.length; i++) {
    var key = workspaceKey(list[i])
    if (key === null || key.indexOf("name:") !== 0) continue
    var name = String(list[i].name || "").replace(/[\u0000-\u001f\u007f]/g, "").trim()
    if (name !== "") out[key] = name
  }
  return out
}

// The workspace that a person names on the command line. The name that Hyprland
// shows leads to the key of that workspace. A workspace that has the name as its
// key comes first, and a name that two workspaces show leads nowhere.
function namedWorkspaceKey(value, shownNames) {
  var key = normalizeWorkspaceKey(value)
  if (key === null || key.indexOf("name:") !== 0 || !shownNames || shownNames[key]) return key
  var found = null
  for (var each in shownNames) {
    if ("name:" + shownNames[each] !== key) continue
    if (found !== null) return key
    found = each
  }
  return found === null ? key : found
}

// Use the compositor's reply for sync. QML workspace objects can carry old ids after a swap.
function workspaceSnapshot(workspaces) {
  var list = workspaces instanceof Array ? workspaces : []
  var ids = []
  var monitors = {}
  var names = {}
  var layouts = {}
  for (var i = 0; i < list.length; i++) {
    var workspace = list[i]
    var key = workspaceKey(workspace)
    if (key === null) continue
    if (ids.indexOf(key) === -1) ids.push(key)
    // Without an id, the key is already the part that a rename does not change.
    var hasId = workspace.id !== null && workspace.id !== undefined
    names[hasId ? String(workspace.id) : key] = key
    var monitor = workspace.monitor
    var name = normalizeMonitorName(monitor && typeof monitor === "object" ? monitor.name : monitor)
    if (name !== null) monitors[key] = name
    var layout = String(workspace.tiledLayout || workspace.tiled_layout || "")
    var prefix = "lua:" + LAYOUT_PREFIX
    if (layout.indexOf(prefix) === 0) layout = layout.slice(prefix.length)
    if (layout !== "") layouts[key] = layout
  }
  return { ids: ids, monitors: monitors, names: names, layouts: layouts }
}

function workspaceRenames(previous, current) {
  var out = {}
  if (!previous || !uniqueWorkspaceNames(current)) return out
  for (var id in current) {
    var before = previous[id]
    var after = current[id]
    if (before && before !== after && before.indexOf("name:") === 0 && after.indexOf("name:") === 0) {
      out[before] = after
    }
  }
  return out
}

function uniqueWorkspaceNames(names) {
  var seen = {}
  for (var id in names) {
    var name = names[id]
    if (name.indexOf("name:") !== 0) continue
    if (seen[name]) return false
    seen[name] = true
  }
  return true
}

// Re-key all profiles together. Simultaneous name swaps must read from the original maps.
function renamedWorkspaces(config, renames) {
  var map = {}
  for (var from in (renames || {})) {
    var before = workspaceKey(from)
    var after = workspaceKey(renames[from])
    if (before && after && before !== after && before.indexOf("name:") === 0 && after.indexOf("name:") === 0) {
      map[before] = after
    }
  }
  var draft = normalizeConfig(config)
  var changed = false
  for (var i = 0; i < draft.profiles.length; i++) {
    var profile = draft.profiles[i]
    var assignments = {}
    for (var key in profile.assignments) {
      assignments[map[key] || key] = profile.assignments[key]
      if (map[key]) changed = true
    }
    profile.assignments = assignments
    for (var match in profile.pins) {
      var pin = profile.pins[match]
      if (!map[pin.workspace]) continue
      pin.workspace = map[pin.workspace]
      changed = true
    }
    profile.autostart = normalizeAutostart(profile.autostart.map(function(key) {
      if (map[key]) changed = true
      return map[key] || key
    }))
  }
  return changed ? draft : null
}

var MAX_WORKSPACE_ID = 999999
var MONITOR_SLOTS = 10
var MAX_MONITOR_BLOCK = Math.floor((MAX_WORKSPACE_ID - MONITOR_SLOTS) / MONITOR_SLOTS)

function workspaceLabel(value) {
  var key = normalizeWorkspaceKey(value)
  return key && key.indexOf("name:") === 0 ? key.slice(5) : key
}

function normalizeWorkspaceId(value) {
  var n = Number(value)
  if (!isFiniteNumber(n)) return null
  if (Math.round(n) !== n) return null
  n = Math.round(n)
  if (n < 1 || n > MAX_WORKSPACE_ID) return null
  return String(n)
}

function normalizeMonitorBlock(value) {
  if (value === null || value === undefined || typeof value === "boolean") return null
  if (typeof value === "string" && value.trim() === "") return null
  var n = Number(value)
  if (!isFiniteNumber(n) || Math.round(n) !== n) return null
  n = Math.round(n)
  if (n < 0 || n > MAX_MONITOR_BLOCK) return null
  return n
}

// Parse Omarchy's per-monitor workspace block map (~/.local/state/omarchy/monitors/workspaces):
//   <block>\t<connector>\t<identity>
// Returns { connector -> block } for monitors currently plugged in.
function parseMonitorBlocks(text) {
  var out = {}
  var lines = String(text || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var fields = lines[i].split("\t")
    if (fields.length < 3) continue
    var connector = normalizeMonitorName(fields[1])
    if (connector === null) continue
    var block = normalizeMonitorBlock(fields[0])
    if (block === null) continue
    out[connector] = block
  }
  return out
}

function workspaceBlockOf(value) {
  var id = normalizeWorkspaceId(value)
  if (id === null) return -1
  return Math.floor((Number(id) - 1) / MONITOR_SLOTS)
}

function workspaceSlotOf(value) {
  var id = normalizeWorkspaceId(value)
  if (id === null) return 0
  return ((Number(id) - 1) % MONITOR_SLOTS) + 1
}

function blockWorkspaceIds(block) {
  var b = normalizeMonitorBlock(block)
  if (b === null) return []
  var base = b * MONITOR_SLOTS
  var ids = []
  for (var i = 1; i <= MONITOR_SLOTS; i++) ids.push(String(base + i))
  return ids
}

function mergeMonitorBlockOwners(liveMonitors, monitorBlocks) {
  var out = {}
  if (monitorBlocks && typeof monitorBlocks === "object") {
    for (var mon in monitorBlocks) {
      var monitor = normalizeMonitorName(mon)
      if (monitor === null) continue
      var ids = blockWorkspaceIds(monitorBlocks[mon])
      for (var i = 0; i < ids.length; i++) out[ids[i]] = monitor
    }
  }
  if (liveMonitors && typeof liveMonitors === "object") {
    for (var key in liveMonitors) {
      var name = normalizeMonitorName(liveMonitors[key])
      if (name !== null) out[key] = name
    }
  }
  return out
}

// Display label matching Omarchy's bar: slot 1..10 ("0" when compact for slot 10)
// when per-monitor blocks are active, or the raw workspace number otherwise.
// When `ownBlock` is provided and the workspace belongs to a different block
// (a guest from an unplugged monitor), disambiguate it with `#<id>` so it
// cannot collide with the monitor's own slots.
function workspaceDisplayLabel(value, options) {
  var key = normalizeWorkspaceKey(value)
  if (key === null) return ""
  var opts = options || {}
  if (key.indexOf("name:") === 0) return (opts.names && opts.names[key]) || key.slice(5)
  if (!opts.perMonitor) {
    return opts.compact && key === "10" ? "0" : key
  }
  var slot = workspaceSlotOf(key)
  var ownBlock = normalizeMonitorBlock(opts.ownBlock)
  if (ownBlock !== null && workspaceBlockOf(key) !== ownBlock) {
    return opts.compact ? ("#" + key) : (slot + " (#" + key + ")")
  }
  if (opts.compact && slot === MONITOR_SLOTS) return "0"
  return String(slot)
}

// An app pin's match string. Stored as the user gave it — the class picked
// off a running window, or a regex they typed — and turned into a Hyprland
// matcher by appPattern() at generation time. Control characters are stripped
// because the value ends up inside a Lua string literal, where a raw newline
// is a syntax error rather than an escape.
function normalizeAppMatch(value) {
  var text = String(value === undefined || value === null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
  if (text.length === 0) return null
  return text.slice(0, 120)
}

// One pin: the workspace it sends the app to, and which numbered slots of that
// workspace's layout its windows should take. An empty list means "wherever
// they land", which is what every pin is until a slot is picked.
//
// A list rather than a single slot because an app is not one window: two
// terminals can hold the left and right thirds, and the second one opened
// takes the second slot listed.
//
// `"slot": 2` is still read — it is what the short hand-written form says, and
// what this plugin's own config said before slots could be plural.
var MAX_COMMAND_LENGTH = 4096
// What releases before 1.4.0 cut a saved command to.
var LEGACY_COMMAND_LENGTH = 400
var MAX_ENTRY_ID_LENGTH = 255
var MAX_GROUP_WINDOWS = 32

function cleanCommand(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, MAX_COMMAND_LENGTH)
}

// The id of a desktop entry is its file name without `.desktop`. It only ever
// selects an entry from the catalogue. It never becomes part of a command.
function normalizeEntryId(value) {
  var text = String(value === undefined || value === null ? "" : value).trim()
  if (text.length > MAX_ENTRY_ID_LENGTH || /[\u0000-\u001f\u007f]/.test(text)) return ""
  return text
}

// The parts of a pin that say how its app starts, copied from one pin to the
// next. Each edit that builds a pin again goes through this, because a pin
// that loses its launcher quietly has nothing to open.
function carryLauncher(from, to) {
  if (from.entry) to.entry = from.entry
  if (from.command) {
    to.command = from.command
    if (from.reviewed === true) to.reviewed = true
  }
  return to
}

function normalizeGroup(value) {
  if (typeof value === "boolean") return 0
  var count = Math.round(Number(value))
  return isFiniteNumber(count) && count > 0 ? Math.min(count, MAX_GROUP_WINDOWS) : 0
}

function normalizePin(value) {
  var raw = (value && typeof value === "object") ? value : { workspace: value }
  var workspace = normalizeWorkspaceKey(raw.workspace)
  if (workspace === null) return null

  var name = normalizeAppMatch(raw.name)
  // How this app is started, in one of two forms. `entry` is the id of the
  // desktop entry that opened it. It is kept because the class of the window
  // may be nothing that entry mentions: a terminal app's window is called what
  // we asked the terminal to call it. It is a reference, so each launch builds
  // the command again from the entry that is installed now.
  var entry = normalizeEntryId(raw.entry)
  // `command` is shell text, and it runs only with `reviewed` beside it. The
  // pin editor and `pincommand` set that mark for text the user wrote. Releases
  // before 1.5.0 saved the text of their own launches here without a mark, and
  // the older ones did not quote it. See pinLauncher.
  var typed = String(raw.command === undefined || raw.command === null ? "" : raw.command).trim()
  var command = cleanCommand(typed)
  var input = (raw.slots instanceof Array) ? raw.slots : (raw.slot === undefined ? [] : [raw.slot])
  var slots = []
  var seen = {}
  for (var i = 0; i < input.length; i++) {
    var slot = Math.round(Number(input[i]))
    if (!isFiniteNumber(slot) || slot < 1 || slot > MAX_SLOTS || seen[slot]) continue
    seen[slot] = true
    slots.push(slot)
  }
  // Ascending, so the window opened first takes the leftmost place it was
  // given rather than whichever slot happened to be clicked first.
  slots.sort(function(a, b) { return a - b })
  var pin = { workspace: workspace, slots: slots }
  // Carried only when the class alone would be unreadable — a webapp's window
  // is called `chrome-discord.com__channels_@me-Default`, and nothing on the
  // machine maps that back to "Discord".
  if (name !== null) pin.name = name.slice(0, 60)
  if (entry !== "") pin.entry = entry
  if (command !== "") {
    pin.command = command
    // The mark covers the exact text the user reviewed, so a text that had to
    // be repaired loses it.
    if (raw.reviewed === true && command === typed) pin.reviewed = true
  }
  var group = normalizeGroup(raw.group)
  if (group > 0) {
    pin.group = group
    pin.slots = slots.slice(0, 1)
  }
  return pin
}

function pinEditorError(config, original, match, command, slots, group) {
  var clean = String(match || "").trim()
  if (clean === "") return "Enter a window class."
  if (normalizeAppMatch(clean) !== clean) return "Use a window class with at most 120 characters and no control characters."
  var existing = activeProfile(config).pins || {}
  if (original !== clean && existing[clean]) return "This class already has a pin. Edit that pin instead."
  var cmd = String(command || "")
  if (original === "" && cmd.trim() === "") return "Enter the command that opens this window class."
  if (cmd.length > MAX_COMMAND_LENGTH) return "Use a command with at most " + MAX_COMMAND_LENGTH + " characters."
  if (/[\u0000-\u001f\u007f]/.test(cmd)) return "Use one command line without control characters."
  var list = String(slots || "").trim()
  if (list !== "") {
    var parts = list.split(/[\s,]+/)
    for (var i = 0; i < parts.length; i++) {
      if (!/^\d+$/.test(parts[i]) || Number(parts[i]) < 1 || Number(parts[i]) > MAX_SLOTS) {
        return "Use place numbers from 1 to " + MAX_SLOTS + ", separated by commas."
      }
    }
  }
  var count = Number(group || 0)
  if (!isFiniteNumber(count) || Math.round(count) !== count || count < 0 || count > MAX_GROUP_WINDOWS) {
    return "Use a group count from 0 to " + MAX_GROUP_WINDOWS + "."
  }
  if (count > 0 && slotKeys(clean).length === 0) return "Tabs need a plain window class, not a pattern."
  return ""
}

// `confirmed` says that the user saw this command and saved it. The pin editor
// and `pincommand` pass it. An edit of something else, such as `group`, does
// not, so it cannot approve a command that an older release left behind.
function editedPin(config, original, match, workspace, slots, command, name, group, confirmed) {
  var key = workspaceKey(workspace)
  if (key === null || pinEditorError(config, original, match, command, slots, group) !== "") return null
  var draft = normalizeConfig(config)
  var profile = activeProfile(draft)
  var clean = normalizeAppMatch(match)
  var pin = JSON.parse(JSON.stringify(profile.pins[original] || {}))
  pin.workspace = key
  pin.slots = parseSlots(slots)
  var text = String(command || "").trim()
  pin.reviewed = confirmed === true || (pin.reviewed === true && text === pin.command)
  pin.command = text
  pin.name = String(name || "").trim()
  pin.group = normalizeGroup(group)
  if (original && original !== clean) delete profile.pins[original]
  profile.pins[clean] = normalizePin(pin)
  return draft
}

// Which places a layout claims for an app, wherever that layout is running.
//
// A pin answers "which workspace does this app belong to"; a catch answers
// "which place of this shape belongs to it". They are different questions —
// an app you want on every workspace has no business being moved to one — so a
// catch never emits a window rule, only the slot targeting. Nothing moves; the
// window lands where it was going to and takes the place the layout kept.
//
// Keyed by layout id inside the profile rather than on the layout itself:
// layouts are shared between profiles, and switching profiles is meant to
// change which apps live where.
//
// `"kitty": [2]` is the whole rule and the friendliest thing to type by hand;
// the object form is what the panel writes when it also knows a readable name.
function normalizeCatch(value) {
  var raw = (value && typeof value === "object" && !(value instanceof Array))
    ? value : { slots: value }
  var input = (raw.slots instanceof Array)
    ? raw.slots : (raw.slots === undefined ? [] : [raw.slots])
  var slots = []
  var seen = {}
  for (var i = 0; i < input.length; i++) {
    var slot = Math.round(Number(input[i]))
    if (!isFiniteNumber(slot) || slot < 1 || slot > MAX_SLOTS || seen[slot]) continue
    seen[slot] = true
    slots.push(slot)
  }
  // A catch with no places says nothing at all, and would otherwise sit in the
  // document forever as an entry the panel has to draw and nothing can use.
  if (slots.length === 0) return null
  slots.sort(function(a, b) { return a - b })
  var out = { slots: slots }
  var name = normalizeAppMatch(raw.name)
  if (name !== null) out.name = name.slice(0, 60)
  return out
}

function normalizeCatches(raw, known) {
  var out = {}
  var input = (raw && typeof raw === "object") ? raw : {}
  for (var id in input) {
    var layout = slugify(id)
    // A catch on a layout that was deleted, or on a built-in, has nothing to
    // attach to: built-ins are Hyprland's own tiling and never run our
    // `recalculate`, so a place number means nothing there.
    if (!known[layout]) continue
    var rules = (input[id] && typeof input[id] === "object") ? input[id] : {}
    var kept = {}
    var any = false
    for (var app in rules) {
      var match = normalizeAppMatch(app)
      if (match === null) continue
      var rule = normalizeCatch(rules[app])
      if (rule === null) continue
      kept[match] = rule
      any = true
    }
    if (any) out[layout] = kept
  }
  return out
}

// Hyprland matches window rules by regex, and a bare class would match every
// class containing it — `foot` would claim `footclient` too. Anchor it, the
// same way the wiki writes matchers by hand. A match that already opens with
// `^` is left alone, so `^(firefox|chromium)$` typed into the field works.
function appPattern(match) {
  var text = String(match)
  if (text.charAt(0) === "^") return text
  return "^(" + text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")$"
}

// Slot targeting is decided inside the layout callback, which is plain Lua with
// no regex engine, so it compares classes literally. This turns a match into
// the exact classes it stands for: a bare class is itself, `^(a|b)$` is both,
// and anything with real regex machinery in it gets no slot — the workspace
// pin still works, only the slot is out of reach.
//
// A dot is not treated as machinery: `org.gnome.Nautilus` is a class name, and
// reading its dots as wildcards would cost every GTK app its slot.
var REGEX_MACHINERY = /[\\^$*+?()\[\]{}|]/

function slotKeys(match) {
  var text = String(match)
  if (text.charAt(0) !== "^") return text === "" ? [] : [text]
  var wrapped = /^\^\((.*)\)\$$/.exec(text)
  var inner = wrapped ? wrapped[1] : text
  if (!wrapped && REGEX_MACHINERY.test(text)) return []
  var parts = inner.split("|")
  var out = []
  for (var i = 0; i < parts.length; i++) {
    if (parts[i] === "" || REGEX_MACHINERY.test(parts[i])) return []
    out.push(parts[i])
  }
  return out
}

function findLayout(config, id) {
  var layouts = (config && config.layouts instanceof Array) ? config.layouts : []
  for (var i = 0; i < layouts.length; i++) {
    if (layouts[i].id === String(id)) return layouts[i]
  }
  return null
}

function findProfile(config, name) {
  var profiles = (config && config.profiles instanceof Array) ? config.profiles : []
  for (var i = 0; i < profiles.length; i++) {
    if (profiles[i].name === String(name)) return profiles[i]
  }
  return null
}

function activeProfile(config) {
  return findProfile(config, config && config.activeProfile) ||
    ((config && config.profiles instanceof Array && config.profiles.length > 0)
      ? config.profiles[0] : normalizeProfile({}, []))
}

// What layout a workspace resolves to right now, most specific first: the
// workspace's own choice, then whatever its monitor asks for, then the
// profile's fallback.
function layoutIdForWorkspace(config, workspaceId, monitorName) {
  var profile = activeProfile(config)
  var key = normalizeWorkspaceKey(workspaceId)
  // Guarded the same way `monitors` is below: `activeProfile` hands back
  // whatever is in the document, and `placeTree` builds one by hand with only
  // the fields it needs.
  if (key !== null && profile.assignments && profile.assignments[key]) {
    return profile.assignments[key]
  }
  var monitor = normalizeMonitorName(monitorName)
  if (monitor !== null && profile.monitors && profile.monitors[monitor]) {
    return profile.monitors[monitor]
  }
  return profile.fallback
}

// Whether the plugin has a rule for this workspace. The answer comes from the
// most specific choice there is: the workspace, then its monitor, then the
// profile's default. A named workspace follows the default only when the user
// made it a choice for all workspaces, because an app can own the name.
function isWorkspaceManaged(config, workspaceId, monitorName) {
  var key = workspaceKey(workspaceId)
  if (key === null) return false
  var profile = activeProfile(config)
  var monitor = normalizeMonitorName(monitorName)
  var named = key.indexOf("name:") === 0
  var own = (profile.assignments && profile.assignments[key])
    || (monitor !== null && profile.monitors && profile.monitors[monitor])
  if (own) return own !== UNMANAGED
  return profile.fallback !== UNMANAGED && (!named || !!profile.manageNamed)
}

// Let go of one workspace inside a draft profile. The choice made for it goes.
// When a monitor or a profile default would claim it again, the marker stays in
// its place.
function releaseWorkspace(config, profile, workspaceId, monitorName) {
  var key = workspaceKey(workspaceId)
  if (key === null) return
  delete profile.assignments[key]
  if (isWorkspaceManaged(config, key, monitorName)) profile.assignments[key] = UNMANAGED
}

// Where the layout of a workspace comes from: "workspace", "monitor", "all" for
// the default of the profile, or "" when Omarchy decides.
function layoutSource(config, workspaceId, monitorName) {
  if (!isWorkspaceManaged(config, workspaceId, monitorName)) return ""
  var profile = activeProfile(config)
  if (profile.assignments && profile.assignments[workspaceKey(workspaceId)]) return "workspace"
  var monitor = normalizeMonitorName(monitorName)
  return monitor !== null && profile.monitors && profile.monitors[monitor] ? "monitor" : "all"
}

// Whether a workspace still gets a layout when its own choice goes away.
function inheritsLayout(config, workspaceId, monitorName) {
  var bare = Object.assign({}, activeProfile(config), { assignments: {} })
  return isWorkspaceManaged({ activeProfile: bare.name, profiles: [bare] }, workspaceId, monitorName)
}

// How many narrower choices a pick for a monitor or for all workspaces takes
// away. The panel says so before the pick.
function overruledChoices(config, where) {
  var profile = activeProfile(config)
  var monitors = where.workspaceMonitors || {}
  var out = { workspaces: 0, monitors: 0 }
  if (where.target !== "all" && where.target !== "monitor") return out
  for (var key in profile.assignments) {
    if (where.target === "all" || monitors[key] === where.monitor) out.workspaces++
  }
  if (where.target === "all") out.monitors = Object.keys(profile.monitors).length
  return out
}

// Give a layout to one workspace, to one monitor, or to all of them, inside a
// draft profile. These are three answers to the same question. So a wider pick
// clears the narrower ones under it, or they would overrule it and the pick
// would look dead. `where` is `{ target, workspace, monitor, workspaceMonitors }`.
function claimLayout(config, profile, where, layoutId) {
  var id = String(layoutId)
  var monitors = where.workspaceMonitors || {}
  if (where.target === "all") {
    profile.fallback = id
    profile.manageNamed = id !== UNMANAGED
    profile.assignments = {}
    profile.monitors = {}
    return
  }
  if (where.target === "monitor") {
    var monitor = normalizeMonitorName(where.monitor)
    if (monitor === null) return
    if (!profile.monitors) profile.monitors = {}
    if (id === UNMANAGED && profile.fallback === UNMANAGED) delete profile.monitors[monitor]
    else profile.monitors[monitor] = id
    for (var key in monitors) if (monitors[key] === monitor) delete profile.assignments[key]
    return
  }
  var workspace = workspaceKey(where.workspace)
  if (workspace === null) return
  if (id === UNMANAGED) releaseWorkspace(config, profile, workspace, monitors[workspace])
  else profile.assignments[workspace] = id
}

// Omarchy's Super+L writes one Lua file per workspace under
// ~/.local/state/omarchy/workspace-layouts. The rules of this plugin load after
// those files. So the plugin has to know when to let go of a workspace, or it
// puts its own layout back over the one that the user just picked.
var OMARCHY_MODES = BUILTIN_LAYOUTS.concat(["floating"])

function parseOmarchyToggleLua(text) {
  var matches = parseOmarchyToggleFiles(text)
  return matches.length > 0 ? matches[0] : null
}

function parseOmarchyToggleFiles(text) {
  var source = String(text || "")
  // Newer Omarchy toggle files use `mode = "..."` instead of `layout = "..."`.
  var re = /workspace\s*=\s*"(\d+)"\s*,\s*(?:layout|mode)\s*=\s*"([^"]+)"/g
  var out = []
  var match
  while ((match = re.exec(source)) !== null) {
    var workspace = normalizeWorkspaceId(match[1])
    var layout = String(match[2] || "")
    // Omarchy writes the layout of each busy workspace down before it changes
    // its default, and that can be one of ours.
    if (workspace === null || (OMARCHY_MODES.indexOf(layout) === -1 && !isOwnLayoutRef(layout))) continue
    out.push({ workspace: workspace, layout: layout })
  }
  return out
}

function isOwnLayoutRef(layout) {
  return String(layout).indexOf("lua:" + LAYOUT_PREFIX) === 0
}

// Records contain a workspace id, a stat fingerprint, and the file's Lua text.
function parseOmarchyToggleSnapshot(text) {
  var out = {}
  var records = String(text || "").split("\u001e")
  for (var i = 0; i < records.length; i++) {
    var fields = records[i].split("\u001f")
    if (fields.length < 3) continue
    var key = normalizeWorkspaceId(fields[0])
    if (key === null || fields[1] === "") continue
    var assignments = parseOmarchyToggleFiles(fields.slice(2).join("\u001f"))
    for (var j = 0; j < assignments.length; j++) {
      if (assignments[j].workspace !== key) continue
      out[key] = { layout: assignments[j].layout, stamp: fields[1] }
      break
    }
  }
  return out
}

// The command that prints the files that Super+L wrote, one record each. It
// first deletes those in `forget`, which maps a workspace to the stamp of the
// file that was read. The stamp has nanoseconds, so a file that is written
// again with the same content is still a new choice.
//
// Omarchy did not write a file above MAX_TOGGLE_BYTES, so the scan skips it. In
// a folder with more than MAX_TOGGLE_FILES, the lowest workspace numbers count.
// `head` limits a file that grows after `find` saw its size. A shell glob would
// hold all names of the folder in memory, and `sort -S` does not.
function omarchyToggleScanArgs(dir, forget) {
  var args = ["sh", "-c", [
    'dir=$1; shift; [ -d "$dir" ] && [ -r "$dir" ] || exit 1',
    "stamp() { stat -Lc '%i:%y:%z:%s' -- \"$1\" 2>/dev/null; }",
    'while [ $# -ge 2 ]; do',
    '  [ "$(stamp "$dir/$1.lua")" = "$2" ] && rm -f -- "$dir/$1.lua"; shift 2',
    'done',
    'find -L "$dir" -mindepth 1 -maxdepth 1 -name "[0-9]*.lua" ! -name "*[!0-9]*.lua" -type f \\',
    '  -size -' + (MAX_TOGGLE_BYTES + 1) + 'c -printf "%f\\n" 2>/dev/null |',
    'LC_ALL=C sort -n -S 1M | head -n ' + MAX_TOGGLE_FILES + ' | while IFS= read -r name; do',
    '  stamp=$(stamp "$dir/$name") || continue',
    '  content=$(head -c ' + MAX_TOGGLE_BYTES + ' -- "$dir/$name") || continue',
    "  printf '\\036%s\\037%s\\037%s\\n' \"${name%.lua}\" \"$stamp\" \"$content\"",
    'done; exit 0'
  ].join("\n"), "workspace-layout-toggles", String(dir)]
  for (var key in (forget || {})) args.push(String(key), String(forget[key]))
  return args
}

// Super+L belongs to Omarchy, and so does a workspace on which the user pressed
// it. The plugin lets go there, and it never claims a workspace because of the
// key. Returns a new document, or null when there is nothing to let go of.
//
// Omarchy floats the windows of a workspace and leaves its tiled layout as it
// is, so the file is the only sign of that mode. followLiveLayouts sees the
// others. `previous` is null on the first read: a file from an earlier session
// is not a press, and the document says what the workspace should have.
function followOmarchyToggles(config, previous, snapshot, workspaceMonitors) {
  if (!previous) return null
  var monitors = workspaceMonitors || {}
  var normalized = normalizeConfig(config)
  var draft = null
  for (var key in (snapshot || {})) {
    if (snapshot[key].layout !== "floating") continue
    if (previous[key] && previous[key].stamp === snapshot[key].stamp) continue
    if (!isWorkspaceManaged(normalized, key, monitors[key])) continue
    if (!draft) draft = JSON.parse(JSON.stringify(normalized))
    releaseWorkspace(draft, activeProfile(draft), key, monitors[key])
  }
  return draft
}

// Let go of a workspace that somebody else gave another layout.
//
// Super+L leaves no file when the next layout is the default of Omarchy, and a
// key of the user can set a rule directly. The layout that Hyprland runs is
// then the only sign. `record` holds what earlier replies showed. A layout that
// never showed up on a workspace was not replaced, it was not there yet. And a
// new layout counts when 2 replies in a row show it, because a config reload
// also changes the layouts for a moment.
//
// hyprctl can report the name of another Lua layout than the one that runs. So
// each Lua layout will do for a workspace that should have one of ours.
function followLiveLayouts(config, reply, record) {
  var normalized = normalizeConfig(config)
  var confirmed = (record && record.confirmed) || {}
  var suspects = (record && record.suspects) || {}
  var out = { confirmed: {}, suspects: {}, document: null }
  for (var i = 0; i < reply.ids.length; i++) {
    var key = reply.ids[i]
    var monitor = reply.monitors[key]
    if (!isWorkspaceManaged(normalized, key, monitor)) continue
    var wanted = layoutIdForWorkspace(normalized, key, monitor)
    var live = reply.layouts[key]
    if (isBuiltin(live) ? live === wanted : !isBuiltin(wanted)) {
      out.confirmed[key] = wanted
    } else if (isBuiltin(live) && confirmed[key] === wanted) {
      out.confirmed[key] = wanted
      if (suspects[key] !== live) {
        out.suspects[key] = live
        continue
      }
      if (!out.document) out.document = JSON.parse(JSON.stringify(normalized))
      releaseWorkspace(out.document, activeProfile(out.document), key, monitor)
    }
  }
  return out
}

// The workspaces that the first document manages and the second one does not.
// `monitors` names the monitor of each open workspace.
function releasedWorkspaces(before, after, monitors) {
  var where = monitors || {}
  var keys = Object.assign({}, where, activeProfile(before).assignments)
  return Object.keys(keys).filter(function(key) {
    return isWorkspaceManaged(before, key, where[key]) && !isWorkspaceManaged(after, key, where[key])
  })
}

// Runs before the rules. Somebody else took these workspaces, and the user can
// pick a layout for one of them before the rules without it have run. The pick
// is a new claim then, and not the old one that still stands.
function letGoLua(ids) {
  if (ids.length === 0) return ""
  return "do\n  local W = _G.__omarchy_wsl\n  if W and W.let_go then\n" +
    ids.map(function(id) { return "    W.let_go(" + luaString(id) + ")\n" }).join("") + "  end\nend\n"
}

// The workspaces whose Super+L file names another layout than the document
// gives them, because the user picked that one in the panel later. Omarchy reads
// the file to know where the next press starts, and it skips a menu choice that
// the file already names. So the file has to go. One that names a layout of this
// plugin always has to, because only the document says where those go.
function staleOmarchyToggles(config, snapshot, workspaceMonitors) {
  var monitors = workspaceMonitors || {}
  var out = []
  for (var key in (snapshot || {})) {
    var managed = isWorkspaceManaged(config, key, monitors[key])
    if (isOwnLayoutRef(snapshot[key].layout)
      || (managed && layoutIdForWorkspace(config, key, monitors[key]) !== snapshot[key].layout)) out.push(key)
  }
  return out
}

// The app names that a place on the canvas shows in `room` lines. It shows 2 names
// at most, and counts the other apps.
function placeLines(apps, room) {
  if (room < 1 || apps.length === 0) return []
  if (apps.length <= Math.min(room, 2)) return apps.slice()
  if (room === 1) return [apps[0] + " +" + (apps.length - 1)]
  var shown = Math.min(room - 1, 2)
  return apps.slice(0, shown).concat("+" + (apps.length - shown))
}

// The pins in the active profile, as a sorted list, so the generated file is
// stable across edits that only reorder the JSON.
function pinEntries(config) {
  var profile = activeProfile(config)
  var pins = (profile && profile.pins && typeof profile.pins === "object") ? profile.pins : {}
  var out = []
  for (var match in pins) {
    var entry = {
      match: match,
      workspace: pins[match].workspace,
      slots: pins[match].slots,
      name: pins[match].name || "",
      command: pins[match].command || ""
    }
    if (pins[match].entry) entry.entry = pins[match].entry
    if (pins[match].reviewed) entry.reviewed = true
    if (pins[match].group) entry.group = pins[match].group
    out.push(entry)
  }
  out.sort(function(a, b) { return a.match < b.match ? -1 : (a.match > b.match ? 1 : 0) })
  return out
}

// What the panel lists under one workspace.
function pinsForWorkspace(config, workspaceId) {
  var key = normalizeWorkspaceKey(workspaceId)
  if (key === null) return []
  var entries = pinEntries(config)
  var out = []
  for (var i = 0; i < entries.length; i++) {
    if (entries[i].workspace === key) out.push(entries[i])
  }
  return out
}

// Apps from the first place to the last. The ones without a place come after
// them, and apps with the same place keep their order.
function inPlaceOrder(apps) {
  function first(app) { return app.slots && app.slots.length > 0 ? app.slots[0] : Infinity }
  return apps.map(function(app, index) { return { app: app, index: index } }).sort(function(a, b) {
    var left = first(a.app)
    var right = first(b.app)
    return left === right ? a.index - b.index : (left < right ? -1 : 1)
  }).map(function(each) { return each.app })
}

// Where an app is pinned right now, or "" — the panel says so before a click
// moves a pin from one workspace to another.
function pinnedWorkspace(config, match) {
  var clean = normalizeAppMatch(match)
  if (clean === null) return ""
  var profile = activeProfile(config)
  var pins = (profile && profile.pins && typeof profile.pins === "object") ? profile.pins : {}
  return pins[clean] ? pins[clean].workspace : ""
}

// The apps pinned to each numbered slot of a workspace, indexed from zero, so
// the canvas can write their names inside the tile they claim. A pin with no
// slot is not here — it belongs to the workspace, not to a place in it.
function slotApps(config, workspaceId, monitorName) {
  var out = []
  var i, j, slots, slot
  // Catches first, so an app named by both reads in the order the generated
  // Lua applies them: the layout keeps a place for it, and a pin on this
  // workspace overrides where that is.
  var caught = catchesForWorkspace(config, workspaceId, monitorName)
  for (i = 0; i < caught.length; i++) {
    slots = caught[i].slots
    for (j = 0; j < slots.length; j++) {
      slot = slots[j]
      while (out.length < slot) out.push([])
      if (out[slot - 1].indexOf(caught[i].match) === -1) out[slot - 1].push(caught[i].match)
    }
  }
  var entries = pinsForWorkspace(config, workspaceId)
  for (i = 0; i < entries.length; i++) {
    slots = entries[i].slots
    for (j = 0; j < slots.length; j++) {
      slot = slots[j]
      while (out.length < slot) out.push([])
      if (out[slot - 1].indexOf(entries[i].match) === -1) out[slot - 1].push(entries[i].match)
    }
  }
  return out
}

// The apps that have a place, whether they share it as tabs, and how many tabs
// that is. `pins` comes from pinsForWorkspace.
function placeTabs(pins, place) {
  var here = pins.filter(function(pin) { return pin.slots.indexOf(place) !== -1 })
  var on = here.length > 0 && here.every(function(pin) { return pin.group > 0 })
  return {
    apps: here.map(function(pin) { return pin.match }),
    on: on,
    count: on ? here.reduce(function(sum, pin) { return sum + pin.group }, 0) : 0
  }
}

// The apps of a place become one tab group, or separate windows again. Tabs are
// in one place, so an app with 2 places gets 2 tabs in this one.
function setPlaceTabs(config, workspaceId, place, on) {
  var pins = activeProfile(config).pins
  placeTabs(pinsForWorkspace(config, workspaceId), place).apps.forEach(function(match) {
    if (on) {
      pins[match].group = pins[match].group || Math.min(MAX_GROUP_WINDOWS, pins[match].slots.length)
      pins[match].slots = [place]
    } else delete pins[match].group
  })
}

// Where an app goes when the user points at a place, or at no place, which is 0.
// An app is not one window: a second place gives it a second window, and a place
// that it already has goes away. Tabs are in one place, so an app with tabs
// moves. An app that comes to a place with tabs is one more tab, and it is a
// window again when it leaves. A number of tabs that the user set stays.
function aimedPin(config, workspaceId, match, place) {
  var pin = activeProfile(config).pins[match] || {}
  var slots = pin.slots instanceof Array ? pin.slots.slice() : []
  var at = slots.indexOf(place)
  var goal = place > 0 ? (at === -1 ? place : 0) : (slots[0] || 0)
  var others = pinsForWorkspace(config, workspaceId).filter(function(other) { return other.match !== match })
  var group = pin.group > 1 ? pin.group : (placeTabs(others, goal).on ? 1 : 0)
  if (place > 0 && (group > 0 || pin.group > 0)) slots = at === -1 ? [place] : []
  else if (place > 0 && at === -1) slots.push(place)
  else if (place > 0) slots.splice(at, 1)
  return { slots: slots, group: group }
}

// The catch rules a layout carries, as a sorted list, so the generated file is
// stable across edits that only reorder the JSON.
function catchEntries(config, layoutId) {
  var profile = activeProfile(config)
  var all = (profile && profile.catches && typeof profile.catches === "object")
    ? profile.catches : {}
  var rules = all[slugify(String(layoutId === undefined ? "" : layoutId))]
  if (!rules) return []
  var out = []
  for (var match in rules) {
    out.push({ match: match, slots: rules[match].slots, name: rules[match].name || "" })
  }
  out.sort(function(a, b) { return a.match < b.match ? -1 : (a.match > b.match ? 1 : 0) })
  return out
}

// The same, resolved through whatever layout the workspace is running right
// now — which is the whole point of a catch: it follows the shape, so moving a
// layout to another workspace takes its apps' places with it.
function catchesForWorkspace(config, workspaceId, monitorName) {
  if (!isWorkspaceManaged(config, workspaceId, monitorName)) return []
  return catchEntries(config, layoutIdForWorkspace(config, workspaceId, monitorName))
}

// Every app the active profile catches anywhere, for the panel's name lookup.
function catchedApps(config) {
  var profile = activeProfile(config)
  var all = (profile && profile.catches && typeof profile.catches === "object")
    ? profile.catches : {}
  var out = []
  for (var id in all) {
    var entries = catchEntries(config, id)
    for (var i = 0; i < entries.length; i++) out.push(entries[i])
  }
  return out
}

// One entry in the catalogue the search reads: an app the panel knows about,
// either because a window of it is open or because the machine has a desktop
// entry for it. A plain string is the degenerate case — a class and nothing
// else — which is what a running window with no entry amounts to.
//
// An installed app hands over the parsed arguments of its entry, and the shell
// text is made from them here. A caller has no way to pass its own version.
function normalizeCatalogEntry(value) {
  var raw = (value && typeof value === "object") ? value : { match: value }
  var match = normalizeAppMatch(raw.match)
  if (match === null) return null
  var name = normalizeAppMatch(raw.name)
  var args = argumentList(raw.args)
  return {
    match: match,
    name: name === null ? match : name,
    // The id and the parsed arguments of the desktop entry. Empty for a window
    // that has no entry.
    id: normalizeEntryId(raw.id),
    args: args,
    // The unparsed `Exec` line. Only legacyLaunchTexts reads it, to recognize
    // what an older release saved. It never runs.
    exec: String(raw.exec || ""),
    command: args.length > 0 ? shellCommandFromArgs(args) : String(raw.command || ""),
    // A command that needs a terminal wrapped around it before it is a window.
    terminal: raw.terminal === true,
    running: raw.running === true
  }
}

// The catalogue by window class and by entry id. The first entry of a class
// wins, so a caller can order its own preferences. The panel builds this once
// for each read of the machine's entries and passes it on. An index that comes
// back in is returned as it is.
function catalogIndex(catalog) {
  if (catalog && catalog.byMatch && catalog.byId) return catalog
  var list = (catalog instanceof Array) ? catalog : []
  var index = { entries: [], byMatch: {}, byId: {}, legacy: {} }
  for (var i = 0; i < list.length; i++) {
    var entry = normalizeCatalogEntry(list[i])
    if (entry === null) continue
    index.entries.push(entry)
    if (!index.byMatch[entry.match]) index.byMatch[entry.match] = entry
    if (entry.id !== "" && !index.byId[entry.id]) index.byId[entry.id] = entry
  }
  return index
}

// The Apps search. Empty query lists what is pinned here and nothing else, so
// the section stays two lines until you go looking; typing searches the whole
// catalogue — every window open and every app installed — by name and by class.
//
// Ranking is running-before-installed and name-before-class, because the app
// you are looking at beats the app you merely own, and you searched for the
// word you read on screen rather than the class behind it.
//
// The query itself is always offered as a last row when it matches nothing
// exactly. That row is what pins an app the machine has no entry for — and
// what takes a hand-written matcher, so the search field is also the class
// field.
function searchApps(config, workspaceId, catalog, query, limit) {
  var key = normalizeWorkspaceKey(workspaceId)
  var typed = normalizeAppMatch(query)
  var needle = typed === null ? "" : typed.toLowerCase()
  var cap = (limit === undefined || limit === null) ? 6 : limit
  var pinned = key === null ? [] : pinsForWorkspace(config, key)
  var index = catalogIndex(catalog)
  var known = index.byMatch
  var i

  var rows = []
  var here = {}
  for (i = 0; i < pinned.length; i++) {
    var pin = pinned[i]
    here[pin.match] = true
    var pinEntry = known[pin.match] || (pin.entry ? index.byId[pin.entry] : undefined)
    // A search narrows the pinned rows too. With nothing typed they are the
    // whole list, which is the point of the section; while typing, a pin that
    // has nothing to do with the query is in the way.
    if (needle !== "") {
      var pinName = (pinEntry ? pinEntry.name : pin.match).toLowerCase()
      if (pinName.indexOf(needle) === -1 && pin.match.toLowerCase().indexOf(needle) === -1) continue
    }
    var launcher = pinLauncher(pin, index)
    rows.push({
      match: pin.match,
      name: pin.name || (pinEntry ? pinEntry.name : pin.match),
      running: known[pin.match] ? known[pin.match].running : false,
      pinned: true,
      slots: pin.slots,
      group: pin.group || 0,
      // `command`, `app`, `review` or `none`: what opens this app, for the row
      // that says why the workspace button leaves it out.
      launcher: launcher.kind,
      elsewhere: "",
      literal: false
    })
  }

  var exact = typed !== null && here[typed] === true
  for (i = 0; i < pinned.length; i++) here[pinned[i].match] = true
  var hidden = 0

  if (needle !== "") {
    var scored = []
    for (var match in known) {
      if (here[match]) continue
      var candidate = known[match]
      var nameAt = candidate.name.toLowerCase().indexOf(needle)
      var classAt = candidate.match.toLowerCase().indexOf(needle)
      if (nameAt === -1 && classAt === -1) continue
      if (candidate.match === typed) exact = true
      // Lower sorts first: running beats installed, a name beats a class, and
      // a word that starts with what you typed beats one that merely contains
      // it.
      var rank = (candidate.running ? 0 : 4) +
        (nameAt === 0 || classAt === 0 ? 0 : 2) +
        (nameAt !== -1 ? 0 : 1)
      scored.push({ rank: rank, entry: candidate })
    }
    scored.sort(function(a, b) {
      if (a.rank !== b.rank) return a.rank - b.rank
      return a.entry.name < b.entry.name ? -1 : (a.entry.name > b.entry.name ? 1 : 0)
    })

    var room = cap - rows.length
    if (room < 0) room = 0
    hidden = scored.length > room ? scored.length - room : 0
    for (i = 0; i < scored.length && i < room; i++) {
      var found = scored[i].entry
      rows.push({
        match: found.match,
        name: found.name,
        running: found.running,
        pinned: false,
        slots: [],
        group: 0,
        launcher: found.command === "" ? "none" : "app",
        elsewhere: pinnedWorkspace(config, found.match),
        literal: false
      })
    }
  }

  if (typed !== null && !exact) {
    rows.push({
      match: typed,
      name: typed,
      running: false,
      pinned: false,
      slots: [],
      group: 0,
      launcher: "none",
      elsewhere: pinnedWorkspace(config, typed),
      literal: true
    })
  }
  return { rows: rows, hidden: hidden }
}

// ----------------------------------------------------------------- launchers

// Every text an older release could have saved on a pin for this entry.
//
// 1.4.1 quoted each argument. The releases before it joined the arguments with
// spaces, or kept the raw `Exec` line when there were none. For a terminal app
// they saved the text after the terminal was wrapped around it, under the class
// of the pin. The same function wraps it here, so the two texts are equal.
function legacyLaunchTexts(entry, match) {
  var plain = [entry.args.join(" "), entry.exec, shellCommandFromArgs(entry.args)]
  var out = []
  function add(text) {
    var clean = cleanCommand(text)
    if (clean === "") return
    out.push(clean)
    if (clean.length > LEGACY_COMMAND_LENGTH) out.push(clean.slice(0, LEGACY_COMMAND_LENGTH).trim())
  }
  for (var i = 0; i < plain.length; i++) {
    if (cleanCommand(plain[i]) === "") continue
    add(plain[i])
    if (!entry.terminal) continue
    for (var t = 0; t < TERMINALS.length; t++) add(terminalLaunch(TERMINALS[t].id, match, plain[i]))
    add(terminalLaunch("", match, plain[i]))
  }
  return out
}

// The desktop entry that an unmarked command came from, or null.
//
// The text only selects the entry. The launch then builds its command from the
// entry, so nothing in the old text reaches a shell. Two entries that explain
// the same text are an answer only when they run the same thing. A text that
// looks harmless is not enough: the old join lost the argument boundaries.
function legacyEntry(match, command, index) {
  var memo = match + "\n" + command
  if (index.legacy[memo] !== undefined) return index.legacy[memo]
  var found = null
  for (var i = 0; i < index.entries.length; i++) {
    var entry = index.entries[i]
    if (entry.id === "" || entry.command === "") continue
    if (legacyLaunchTexts(entry, match).indexOf(command) === -1) continue
    if (found !== null && (found.command !== entry.command || found.terminal !== entry.terminal)) {
      found = null
      break
    }
    if (found === null) found = entry
  }
  index.legacy[memo] = found
  return found
}

// What opens a pinned app. This is the only place that decides it, so the
// button, the command line and the login plan all follow the same rule.
//
//   command  text the user wrote, and only with the mark that says so
//   app      a desktop entry, whose arguments are quoted again for each launch
//   review   text without the mark that no installed entry explains
//   none     nothing on this machine opens this class
//
// A `review` pin has no command here. A caller cannot start it by mistake.
function pinLauncher(pin, index) {
  if (pin.command && pin.reviewed === true) {
    return { kind: "command", command: pin.command, entry: "", terminal: false, windowClass: "" }
  }
  var entry = pin.command ? legacyEntry(pin.match, pin.command, index) : null
  if (pin.command && entry === null) {
    return { kind: "review", command: "", entry: "", terminal: false, windowClass: "" }
  }
  if (entry === null && pin.entry) entry = index.byId[pin.entry] || null
  if (entry === null) entry = index.byMatch[pin.match] || null
  if (entry === null || entry.command === "") {
    return { kind: "none", command: "", entry: "", terminal: false, windowClass: "" }
  }
  return {
    kind: "app",
    command: entry.command,
    entry: entry.id,
    terminal: entry.terminal,
    // A pin that already has a class of its own asks the terminal for exactly
    // that class. Without one, the panel makes a new class for it.
    windowClass: entry.terminal && pin.match !== entry.match && isTerminalClass(pin.match) ? pin.match : ""
  }
}

// The pins of a workspace that wait for the user, because an older release
// saved their command and nothing installed explains it.
function pinsToReview(config, workspaceId, catalog) {
  var pins = pinsForWorkspace(config, workspaceId)
  var index = catalogIndex(catalog)
  var out = []
  for (var i = 0; i < pins.length; i++) {
    if (pinLauncher(pins[i], index).kind !== "review") continue
    out.push({ match: pins[i].match, name: pins[i].name || pins[i].match, command: pins[i].command })
  }
  return out
}

// Replace each saved text that an installed entry explains with a reference to
// that entry, in every profile. Null when there is nothing to replace. This is
// what keeps a pin working after an update changes the entry's arguments.
function rebuiltPins(config, catalog) {
  var draft = normalizeConfig(config)
  var index = catalogIndex(catalog)
  var changed = false
  for (var i = 0; i < draft.profiles.length; i++) {
    var pins = draft.profiles[i].pins
    for (var match in pins) {
      var pin = pins[match]
      if (!pin.command || pin.reviewed === true) continue
      var entry = legacyEntry(match, pin.command, index)
      if (entry === null) continue
      delete pin.command
      pin.entry = entry.id
      changed = true
    }
  }
  return changed ? draft : null
}

// The pin of an app whose window turned out to have another class. It keeps
// everything it had. `entryId` is the entry that the launch used, because the
// new class may be one that no entry on the machine mentions.
function learnedPin(pin, from, entryId) {
  var next = { workspace: pin.workspace, slots: pin.slots, name: pin.name || from, group: pin.group || 0 }
  carryLauncher(pin, next)
  var entry = normalizeEntryId(entryId)
  if (entry !== "" && next.reviewed !== true) {
    next.entry = entry
    delete next.command
  }
  return normalizePin(next)
}

// What the workspace is short of: for every app pinned here, how many more of
// its windows it would take to fill the places it was given.
//
// An app pinned to three places wants three windows, not one — pressing the
// button once should furnish the workspace, so each entry carries a count and
// the caller starts that many. Windows already here are subtracted; windows of
// the same app on another workspace are not, because the user put them there.
//
// `present` maps a window class to how many of its windows are on this
// workspace right now.
//
// Everything in the answer can be started. A pin that waits for a review is not
// in it. pinsToReview lists those.
function missingApps(config, workspaceId, catalog, present, tiledPresent) {
  var pins = pinsForWorkspace(config, workspaceId)
  var here = (present && typeof present === "object") ? present : {}
  var index = catalogIndex(catalog)
  var out = []
  for (var i = 0; i < pins.length; i++) {
    var launcher = pinLauncher(pins[i], index)
    if (launcher.command === "") continue
    var found = index.byMatch[pins[i].match] || index.byId[launcher.entry]
    var wanted = pins[i].group || (pins[i].slots.length > 0 ? pins[i].slots.length : 1)
    var counts = pins[i].group && tiledPresent ? tiledPresent : here
    var classes = slotKeys(pins[i].match)
    if (classes.length === 0) classes = [pins[i].match]
    var have = 0
    for (var c = 0; c < classes.length; c++) have += Number(counts[classes[c]]) || 0
    if (have >= wanted) continue
    out.push({
      match: pins[i].match,
      name: pins[i].name || (found ? found.name : pins[i].match),
      workspace: pins[i].workspace,
      command: launcher.command,
      entry: launcher.entry,
      terminal: launcher.terminal,
      windowClass: launcher.windowClass,
      count: wanted - have
    })
  }
  return out
}

// How many windows the "open these" button is about to start.
function missingCount(missing) {
  var total = 0
  var list = (missing instanceof Array) ? missing : []
  for (var i = 0; i < list.length; i++) total += Math.max(1, Number(list[i].count) || 1)
  return total
}

// ---------------------------------------------------------------- autostart

// Which workspaces open their pinned apps by themselves, as a list of
// workspace ids on the profile. It belongs to the profile because the pins do:
// a `focus` profile can furnish workspace 9 that `default` leaves empty.
//
// A list rather than a flag per pin: what is being asked for is one press of
// the workspace's own "open these" button, made once, for the workspace as a
// whole.
function normalizeAutostart(value) {
  var raw = (value instanceof Array) ? value : []
  var seen = {}
  var out = []
  for (var i = 0; i < raw.length; i++) {
    var id = normalizeWorkspaceKey(raw[i])
    if (id === null || seen[id]) continue
    seen[id] = true
    out.push(id)
  }
  out.sort(function(a, b) {
    var an = normalizeWorkspaceId(a)
    var bn = normalizeWorkspaceId(b)
    if (an !== null && bn !== null) return Number(an) - Number(bn)
    if (an !== null) return -1
    if (bn !== null) return 1
    return a.localeCompare(b)
  })
  return out
}

function autostartWorkspaces(config) {
  var profile = activeProfile(config)
  var list = (profile && profile.autostart instanceof Array) ? profile.autostart : []
  return list.slice()
}

function isAutostart(config, workspaceId) {
  var key = normalizeWorkspaceKey(workspaceId)
  if (key === null) return false
  return autostartWorkspaces(config).indexOf(key) !== -1
}

// The setting is a toggle rather than two commands: the panel has one button
// for it, and the workspace it names is either in the list or not.
function toggledAutostart(list, workspaceId) {
  var out = normalizeAutostart(list)
  var key = normalizeWorkspaceKey(workspaceId)
  if (key === null) return out
  var at = out.indexOf(key)
  if (at === -1) out.push(key)
  else out.splice(at, 1)
  return normalizeAutostart(out)
}

// Handing a workspace back, or releasing its apps, releases this with them: a
// workspace with nothing pinned to it has nothing to open, and a mark left
// behind would come back to life the next time something was pinned there.
function withoutAutostart(list, workspaceId) {
  var out = normalizeAutostart(list)
  var key = normalizeWorkspaceKey(workspaceId)
  if (key === null) return out
  var at = out.indexOf(key)
  if (at !== -1) out.splice(at, 1)
  return out
}

// What one login opens. Grouped by workspace because a launch is per
// workspace — the rule that puts each window in its place is keyed by where it
// is going — and a workspace with nothing missing is left out, so a session
// that came back with half its windows already open only gets the other half.
function autostartPlan(config, catalog, windowsByWorkspace, tiledByWorkspace) {
  var ids = autostartWorkspaces(config)
  var windows = (windowsByWorkspace && typeof windowsByWorkspace === "object")
    ? windowsByWorkspace : {}
  var out = []
  for (var i = 0; i < ids.length; i++) {
    var apps = missingApps(config, ids[i], catalog, windows[ids[i]], tiledByWorkspace && tiledByWorkspace[ids[i]])
    if (apps.length === 0) continue
    out.push({ workspace: ids[i], apps: apps })
  }
  return out
}

// ---------------------------------------------------------------- terminals

// A `Terminal=true` desktop entry — nvim, btop, a TUI music player — is a
// command, not a window. Run it as-is and the process exits the moment it
// finds no tty; run it in a terminal and the window carries the *terminal's*
// class, so the pin that asked for it never matches.
//
// Both go away by asking the terminal for a window class: `ghostty
// --class=nvim -e nvim` opens a window Hyprland calls `nvim`, which is what
// the pin was written against.
var TERMINALS = [
  { id: "ghostty", classFlag: "--class=", exec: "-e" },
  { id: "foot", classFlag: "--app-id=", exec: "-e" },
  { id: "alacritty", classFlag: "--class=", exec: "-e" },
  { id: "kitty", classFlag: "--class=", exec: "" },
  { id: "wezterm", classFlag: "--class=", exec: "start --" }
]

// A class that every terminal accepts: at least two elements with a dot between
// them, letters, digits, `_` and `-`, and no element that starts with a digit.
// These characters are also literal in a shell, so the class needs no quotes.
function isTerminalClass(value) {
  return /^[A-Za-z_-][A-Za-z0-9_-]*(\.[A-Za-z_-][A-Za-z0-9_-]*)+$/.test(String(value || ""))
}

// The window class to ask a terminal for. Not the class the user typed: GTK
// refuses an app id with no dot in it, so ghostty ignores `--class=nvim`
// outright and a terminal app has to be given a name of our own making. The
// pin learns it from the window that appears, and keeps beside it the entry
// that produced it.
function terminalClassFor(match, workspaceId, config) {
  var clean = normalizeAppMatch(match)
  // slugify() answers "layout" for nothing at all, which would be a lie here.
  var slug = clean === null ? "" : slugify(clean).replace(/[^a-z0-9]/g, "")
  if (slug === "") slug = "app"
  // The workspace is part of the name so the same program pinned to two
  // workspaces gets two classes. Sharing one, the second pin could never be
  // told from the first, and the rule would send both windows to one place.
  var where = workspaceClassToken(workspaceId)
  // `ws` first because a GTK app id element may not start with a digit.
  var base = "omarchy.wsl." + slug.slice(0, 48) + (where === "" ? "" : ".ws" + where)
  var result = base
  var pins = config ? activeProfile(config).pins : {}
  var suffix = 2
  while (pins && pins[result]) result = base + ".p" + suffix++
  return result
}

function terminalSpec(id) {
  for (var i = 0; i < TERMINALS.length; i++) {
    if (TERMINALS[i].id === String(id)) return TERMINALS[i]
  }
  return null
}

// Turn the parsed argument list of a desktop entry into shell text that runs
// each argument literally. A launch command ends up in `/bin/sh -c`, so an
// argument such as a webapp URL holding `;`, `$(...)` or a quote must not reach
// the shell bare. Every argument goes through `shellQuote`.
function shellCommandFromArgs(args) {
  return argumentList(args).map(shellQuote).join(" ")
}

// QML hands over `list<string>` as a sequence wrapper. `Array.isArray` says
// false for it, `instanceof Array` says true. Accept both, and any array-like
// value with a numeric length. The answer is a real array of strings.
function argumentList(args) {
  if (args === null || args === undefined || typeof args === "string") return []
  var isList = args instanceof Array || Array.isArray(args)
  if (!isList && !(typeof args === "object" && typeof args.length === "number")) return []
  var out = []
  for (var i = 0; i < args.length; i++) out.push(String(args[i]))
  return out
}

// The command that opens `command` in a terminal window called `appClass`.
// With no terminal we recognise, fall back to the desktop standard: the app
// opens, but under the terminal's own class, so a pin cannot place it.
function terminalLaunch(terminal, appClass, command) {
  var cmd = String(command || "").trim()
  if (cmd === "") return ""
  var spec = terminalSpec(terminal)
  if (spec === null) return "xdg-terminal-exec " + cmd
  var parts = [spec.id]
  // Ghostty hands a second invocation to the instance already running, which
  // keeps its own class; only a fresh process can be given another.
  if (spec.id === "ghostty") parts.push("--gtk-single-instance=false")
  var cls = normalizeAppMatch(appClass)
  if (cls !== null) parts.push(spec.classFlag + (/^[A-Za-z0-9_.-]+$/.test(cls) ? cls : shellQuote(cls)))
  if (spec.exec !== "") parts.push(spec.exec)
  parts.push(cmd)
  return parts.join(" ")
}

// The word an app is known by, reduced to something a window class can be
// searched for: "Signal Desktop" and "signal-desktop" both come out "signal".
function launchToken(text) {
  var out = String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "")
  return out.slice(0, 24)
}

// Workspace names may contain punctuation that slugify would collapse. Encode
// named selectors for terminal classes so distinct workspaces never share the
// class used to learn a pin back from its newly opened window.
function workspaceClassToken(workspaceId) {
  var key = normalizeWorkspaceKey(workspaceId)
  if (key === null) return ""
  var numeric = normalizeWorkspaceId(key)
  if (numeric !== null) return numeric
  return "n" + contentToken(key)
}

// Pair the windows that just appeared with the launches we are waiting on.
//
// A desktop entry does not have to say what its windows will be called, and
// for a webapp it never does: Omarchy's Discord entry launches Chromium, whose
// window turns up as `chrome-discord.com__channels_@me-Default`. A pin made
// from that entry would name a class no window ever has, so the rule would sit
// there doing nothing — which is exactly what a pin looks like when it is
// broken. Rather than guess harder, watch what the launch actually opened.
//
// Only confident pairings are returned: a class carrying the app's own name,
// or a single new window when a single launch is outstanding. Anything
// ambiguous is left alone — a wrong pin is worse than none.
function matchLaunchedWindows(pending, fresh) {
  var waiting = (pending instanceof Array) ? pending : []
  var classes = (fresh instanceof Array) ? fresh : []
  var pairs = []
  var claimed = {}
  var i, j

  for (i = 0; i < waiting.length; i++) {
    var want = waiting[i]
    var tokens = [launchToken(want.name), launchToken(want.match)]
    var hits = []
    for (j = 0; j < classes.length; j++) {
      if (claimed[classes[j]]) continue
      var lower = String(classes[j]).toLowerCase()
      for (var t = 0; t < tokens.length; t++) {
        if (tokens[t].length >= 3 && lower.indexOf(tokens[t]) !== -1) {
          hits.push(classes[j])
          break
        }
      }
    }
    if (hits.length === 1) {
      claimed[hits[0]] = true
      pairs.push({ match: want.match, become: hits[0] })
    }
  }

  // No "one launch, one new window, they must be the same" fallback: a
  // keyring prompt that happens to appear while an app is starting would
  // steal the pin, and a wrong pin is worse than none. If a class shares
  // nothing with the app's name, the pin stays as written.
  return pairs
}

// Follow the explicit launch request once. Each resulting window opens silently,
// so a slow app cannot reverse a workspace change the user makes afterwards.
function launchAppLua(command, workspaceId, follow) {
  var target = normalizeWorkspaceKey(workspaceId)
  var cmd = String(command || "").replace(/[\u0000-\u001f\u007f]/g, "").trim()
  if (target === null || cmd.length === 0) return ""
  var focus = follow === true
    ? "hl.dispatch(hl.dsp.focus({ workspace = " + luaString(target) + " }))\n" : ""
  return focus + "hl.exec_cmd(" + luaString(cmd) + ", { workspace = " +
    luaString(target + " silent") + " })"
}

function uniqueProfileName(config, base) {
  var name = sanitizeName(base, "profile")
  if (!findProfile(config, name)) return name
  var suffix = 2
  while (findProfile(config, name + " " + suffix)) suffix++
  return name + " " + suffix
}

// Swap two places: every app that was in one is now in the other. Places are
// numbered in fill order, so this is the drag the canvas offers — pick up the
// tile with the browser in it, drop it on the tile with the terminal, and the
// two exchange.
function swappedPins(pins, workspaceId, a, b) {
  var key = normalizeWorkspaceKey(workspaceId)
  var from = Math.round(Number(a))
  var to = Math.round(Number(b))
  var out = {}
  var input = (pins && typeof pins === "object") ? pins : {}
  for (var match in input) {
    var pin = normalizePin(input[match])
    if (pin === null) continue
    if (key === null || pin.workspace !== key || from === to) {
      out[match] = input[match]
      continue
    }
    var slots = []
    for (var i = 0; i < pin.slots.length; i++) {
      var slot = pin.slots[i]
      slots.push(slot === from ? to : (slot === to ? from : slot))
    }
    slots.sort(function(x, y) { return x - y })
    var next = { workspace: pin.workspace, slots: slots }
    if (pin.name) next.name = pin.name
    carryLauncher(pin, next)
    if (pin.group) next.group = pin.group
    out[match] = next
  }
  return out
}

// ------------------------------------------------------------- moving places

// The layout as slots of parts of pieces, each piece with the number of its
// place. Everything about an edit is easier to say in this form than in
// weights and cells. The numbers travel with the pieces, so the windows and the
// apps that hold on to a number travel too.
function placeTree(spec) {
  var numbers = placeNumbers(spec)
  var next = 0
  return spec.weights.map(function(weight, s) {
    return { weight: weight, parts: spec.cells[s].map(function(part) {
      var split = partSplit(part)
      return { weight: partWeight(part), pieces: (split.length > 1 ? split : [100]).map(function(each) {
        return { weight: each, number: numbers[next++] }
      }) }
    }) }
  })
}

// Back to a shape: `weights`, `cells` and `numbers`. A new place has the number
// 0 in the tree and gets the first free one. When places are gone the numbers
// above them close up, and `moved` says where each old number is now, 0 for
// nowhere. `joined` names the place that took over another one.
function treeShape(spec, slots, joined) {
  var weights = []
  var cells = []
  var found = []
  slots.forEach(function(slot) {
    var parts = []
    slot.parts.forEach(function(part) {
      var pieces = part.pieces.filter(function(piece) { return !piece.gone })
      if (pieces.length === 0) return
      pieces.forEach(function(piece) { found.push(piece.number) })
      parts.push(pieces.length === 1 ? part.weight
        : { weight: part.weight, parts: pieces.map(function(piece) { return piece.weight }) })
    })
    if (parts.length === 0) return
    weights.push(slot.weight)
    cells.push(parts)
  })
  if (weights.length === 0) return null

  var numbers = closedUp(found)
  var moved = {}
  for (var old = 1; old <= totalCells(spec.cells); old++) {
    var at = found.indexOf(joined && joined[old] ? joined[old] : old)
    moved[old] = at === -1 ? 0 : numbers[at]
  }
  return { weights: normalizeWeights(weights, weights.length),
    cells: normalizeCells(cells, weights.length), numbers: numbers, moved: moved }
}

// Numbers with gaps, and with 0 for a new place, as 1 to N in the same order.
function closedUp(found) {
  var ranked = found.map(function(number, index) { return index })
  ranked.sort(function(a, b) {
    return (found[a] || found.length + MAX_SLOTS) - (found[b] || found.length + MAX_SLOTS) || a - b
  })
  var out = []
  for (var i = 0; i < ranked.length; i++) out[ranked[i]] = i + 1
  return out
}

// New sizes for the same places: a divider that moves, "Even out", and the extra
// windows that become places. Each place on the canvas keeps its number.
function resizedShape(layout, windowCount, weights, cells) {
  var spec = normalizeLayout(layout)
  var number = {}
  placeAddresses(spec, Math.max(totalCells(spec.cells), Number(windowCount) || 0)).forEach(function(at, index) {
    number[at.slot + ":" + at.part + ":" + at.piece] = index + 1
  })
  var w = normalizeWeights(weights, weights.length)
  var c = normalizeCells(cells, w.length)
  var found = []
  for (var s = 0; s < c.length; s++) {
    for (var p = 0; p < c[s].length; p++) {
      for (var q = 0; q < partPieces(c[s][p]); q++) found.push(number[s + ":" + p + ":" + q] || 0)
    }
  }
  return { weights: w, cells: c, numbers: closedUp(found) }
}

// The layout to cut when `place` is a tile that extra windows are drawn in: the
// same shape with that stack written down, so the cut goes through the tile the
// user sees. Any other place is cut in the layout as it is.
function drawnLayout(layout, place, windowCount) {
  var spec = normalizeLayout(layout)
  var base = totalCells(spec.cells)
  var n = Math.min(MAX_SLOTS, Math.round(Number(windowCount) || 0))
  if (spec.kind !== "ratio" || n <= base) return spec
  var at = placeAddresses(spec, n)[place - 1]
  var stack = spec.overflow === "extend" ? -1 : (spec.overflow === "first" ? 0 : spec.weights.length - 1)
  if (!at || (place <= base && at.slot !== stack)) return spec
  var grown = growForCount(spec.weights, spec.cells, spec.overflow, n)
  var shape = resizedShape(spec, n, grown.weights, grown.cells)
  spec.weights = shape.weights
  spec.cells = shape.cells
  spec.numbers = shape.numbers
  return normalizeLayout(spec)
}

// Where a place is in the tree, or null for a number without a place.
function placeAddress(spec, place) {
  if (spec.kind !== "ratio") return null
  return placeAddresses(spec, totalCells(spec.cells))[Math.round(Number(place)) - 1] || null
}

// Cut the place at `at` in two and put `piece` in the half by `edge`. Three
// levels are enough for any cut: a slot with one thing in it becomes two slots,
// a part of a slot divides along the grain, and across the grain the part gets
// another one beside it.
function cutPlace(spec, slots, at, edge, piece) {
  var after = edge === "left" || edge === "top" ? 0 : 1
  var along = (edge === "left" || edge === "right") === (spec.orientation !== "rows")
  var slot = slots[at.slot]
  var part = slot.parts[at.part]
  if (along && slot.parts.length === 1 && part.pieces.length === 1) {
    slot.weight /= 2
    slots.splice(at.slot + after, 0, { weight: slot.weight, parts: [{ weight: 100, pieces: [piece] }] })
  } else if (along) {
    part.pieces[at.piece].weight /= 2
    piece.weight = part.pieces[at.piece].weight
    part.pieces.splice(at.piece + after, 0, piece)
  } else {
    part.weight /= 2
    slot.parts.splice(at.part + after, 0, { weight: part.weight, pieces: [piece] })
  }
}

// Cut one place in two. The half that is new is empty and has the last number.
// "along" is side by side in a layout of columns, and "across" is the other way.
function splitPlace(layout, place, direction, windowCount) {
  var spec = drawnLayout(layout, place, windowCount)
  var at = placeAddress(spec, place)
  if (at === null || totalCells(spec.cells) >= MAX_SLOTS) return null
  var slots = placeTree(spec)
  var sideways = (direction === "along") === (spec.orientation !== "rows")
  cutPlace(spec, slots, at, sideways ? "right" : "bottom", { weight: 100, number: 0 })
  return treeShape(spec, slots)
}

// The way back from a split: the pieces of a part become one, or else the parts
// of the slot do. The lowest number stays, with the apps of all of them.
function mergePlaces(layout, place) {
  var spec = normalizeLayout(layout)
  var at = placeAddress(spec, place)
  if (at === null) return null
  var slots = placeTree(spec)
  var slot = slots[at.slot]
  var part = slot.parts[at.part]
  var group = part.pieces.length > 1 ? part.pieces : slot.parts.reduce(function(all, each) {
    return all.concat(each.pieces)
  }, [])
  if (group.length < 2) return null
  var numbers = group.map(function(piece) { return piece.number })
  var kept = Math.min.apply(null, numbers)
  var joined = {}
  numbers.forEach(function(number) { joined[number] = kept })
  if (part.pieces.length > 1) part.pieces = [{ weight: 100, number: kept }]
  else slot.parts = [{ weight: 100, pieces: [{ weight: 100, number: kept }] }]
  return treeShape(spec, slots, joined)
}

// Take one place out. The neighbour before it gets the room, or the one after
// the first: the rule that a tiling window manager has for a window that closes.
function removePlace(layout, place) {
  var spec = normalizeLayout(layout)
  var at = placeAddress(spec, place)
  if (at === null) return null
  var slots = placeTree(spec)
  var slot = slots[at.slot]
  var part = slot.parts[at.part]
  var list = part.pieces.length > 1 ? part.pieces : (slot.parts.length > 1 ? slot.parts : slots)
  if (list.length < 2) return null
  var index = list === part.pieces ? at.piece : (list === slot.parts ? at.part : at.slot)
  list[index === 0 ? 1 : index - 1].weight += list[index].weight
  list.splice(index, 1)
  return treeShape(spec, slots)
}

// One column more or less, for the buttons below the canvas. Equal columns stay
// equal. Otherwise "more" cuts the widest one in two, and "less" joins the two
// neighbours that take the least room, so one is the way back from the other.
function steppedShape(layout, step) {
  var spec = normalizeLayout(layout)
  if (spec.kind !== "ratio") return null
  var w = spec.weights
  var slots = placeTree(spec)
  var widest = w.indexOf(Math.max.apply(null, w))
  var even = w[widest] - Math.min.apply(null, w) < 1

  if (step > 0) {
    if (totalCells(spec.cells) >= MAX_SLOTS) return null
    if (!even) slots[widest].weight /= 2
    slots.splice(even ? slots.length : widest + 1, 0,
      { weight: slots[widest].weight, parts: [{ weight: 100, pieces: [{ weight: 100, number: 0 }] }] })
    return treeShape(spec, slots)
  }

  if (w.length < 2) return null
  var at = w.length - 2
  for (var i = w.length - 3; i >= 0; i--) if (w[i] + w[i + 1] < w[at] + w[at + 1] - 1) at = i
  // The places inside a column are work too, so the one with fewer goes.
  var gone = totalCells([spec.cells[at + 1]]) > totalCells([spec.cells[at]]) ? at : at + 1
  slots[gone === at ? at + 1 : at].weight += slots[gone].weight
  slots.splice(gone, 1)
  if (even) slots.forEach(function(slot) { slot.weight = 100 })
  return treeShape(spec, slots)
}

// What the menu of a place can offer.
function placeActions(layout, place) {
  var spec = normalizeLayout(layout)
  var total = totalCells(spec.cells)
  var at = placeAddress(spec, place)
  var out = { split: spec.kind === "ratio" && total < MAX_SLOTS, merge: false, remove: "" }
  if (at === null || total < 2) return out
  out.merge = totalCells([spec.cells[at.slot]]) > 1
  out.remove = out.merge ? "place" : (spec.orientation === "rows" ? "row" : "column")
  return out
}

// Write a new shape on a layout of the document. Where numbers changed, the apps
// follow them in every profile, on each workspace that has this layout.
function applyShape(config, layoutId, shape, workspaceMonitors) {
  var layout = findLayout(config, layoutId)
  if (layout === null || !shape) return
  layout.weights = shape.weights
  layout.cells = shape.cells
  layout.numbers = shape.numbers
  if (!shape.moved) return

  function follow(slots) {
    var out = []
    for (var i = 0; i < slots.length; i++) {
      var now = shape.moved[slots[i]] === undefined ? slots[i] : shape.moved[slots[i]]
      if (now > 0 && out.indexOf(now) === -1) out.push(now)
    }
    return out.sort(function(a, b) { return a - b })
  }
  var monitors = workspaceMonitors || {}
  config.profiles.forEach(function(profile) {
    for (var match in (profile.pins || {})) {
      var pin = profile.pins[match]
      var runs = layoutIdForWorkspace({ profiles: [profile], activeProfile: profile.name },
        pin.workspace, monitors[pin.workspace])
      if (runs === layoutId) pin.slots = follow(pin.slots || [])
    }
    var rules = profile.catches ? profile.catches[layoutId] : null
    for (var app in (rules || {})) {
      rules[app].slots = follow(rules[app].slots || [])
      if (rules[app].slots.length === 0) delete rules[app]
    }
  })
}

// Whether an edit has a result that is not what the layout has now.
function changesShape(layout, shape) {
  var spec = normalizeLayout(layout)
  return !!shape && JSON.stringify([spec.weights, spec.cells, placeNumbers(spec)])
    !== JSON.stringify([shape.weights, shape.cells, shape.numbers])
}

// Which edges of a place can be dropped on: all four, for any place of a ratio
// layout. Three levels are enough for that — a slot with one thing in it
// becomes two slots, a part gets another part beside it, and a part divides
// into pieces along the grain — so there is no cut left to refuse.
function dropDirections(layout, place) {
  var spec = normalizeLayout(layout)
  var addresses = placeAddresses(spec, totalCells(spec.cells))
  if (spec.kind !== "ratio" || addresses[Math.round(Number(place)) - 1] === undefined) return {}
  return { left: true, right: true, top: true, bottom: true }
}

// Drop one place onto an edge of another: the place being carried is taken out
// of the shape, the place under the cursor is cut in two, and the carried one
// is the half nearest the edge. What a tiling window manager does when you move
// a window onto the side of another, except that it is written down. The room
// it came from is shared out.
function movePlace(layout, fromPlace, toPlace, edge, windowCount) {
  var from = Math.round(Number(fromPlace))
  var to = Math.round(Number(toPlace))
  var spec = drawnLayout(drawnLayout(layout, from, windowCount), to, windowCount)
  var source = placeAddress(spec, from)
  var target = placeAddress(spec, to)
  if (source === null || target === null || from === to || !dropDirections(spec, to)[edge]) return null

  var slots = placeTree(spec)
  slots[source.slot].parts[source.part].pieces[source.piece].gone = true
  cutPlace(spec, slots, target, edge, { weight: 100, number: from })
  return treeShape(spec, slots)
}

// Trade the numbers of two places. For a place without a window: the window of
// the other one then goes there, and so does the next that opens.
function swappedNumbers(layout, a, b) {
  var spec = normalizeLayout(layout)
  if (placeAddress(spec, a) === null || placeAddress(spec, b) === null || a === b) return null
  var moved = {}
  moved[a] = b
  moved[b] = a
  return { weights: spec.weights, cells: spec.cells, moved: moved,
    numbers: placeNumbers(spec).map(function(number) { return moved[number] || number }) }
}

// A catch is a place number too, so a swap renumbers it exactly the way it
// renumbers a pin. The catches are handed to the same function dressed as pins
// on one workspace, and only the numbers are read back.
var CATCH_WORKSPACE = "1"

function catchesAsPins(rules) {
  var out = {}
  var input = (rules && typeof rules === "object") ? rules : {}
  for (var match in input) {
    var rule = normalizeCatch(input[match])
    if (rule === null) continue
    out[match] = { workspace: CATCH_WORKSPACE, slots: rule.slots }
  }
  return out
}

// Back the other way, keeping the readable name the catch was carrying: the
// round trip through a pin has nowhere to put it.
function pinsAsCatches(pins, before) {
  var out = {}
  var input = (pins && typeof pins === "object") ? pins : {}
  var previous = (before && typeof before === "object") ? before : {}
  for (var match in input) {
    var rule = normalizeCatch({ slots: input[match].slots })
    if (rule === null) continue
    var older = normalizeCatch(previous[match])
    if (older && older.name) rule.name = older.name
    out[match] = rule
  }
  return out
}

function swappedCatches(rules, a, b) {
  return pinsAsCatches(swappedPins(catchesAsPins(rules), CATCH_WORKSPACE, a, b), rules)
}

// ------------------------------------------------------------------ capture

// A Hyprland group occupies one target. Keep its members for launch counts and capture metadata.
function tiledTargets(clients) {
  var list = clients instanceof Array ? clients : []
  var targets = []
  var seen = {}
  for (var i = 0; i < list.length; i++) {
    var client = list[i]
    if (!client || client.mapped === false || client.floating) continue
    var workspace = client.workspace === undefined ? "" : workspaceKey(client.workspace)
    if (workspace === null) continue
    var grouped = client.grouped instanceof Array && client.grouped.length > 0
    var members = []
    if (grouped) {
      var addresses = client.grouped.concat(client.address ? [client.address] : [])
      for (var a = 0; a < addresses.length; a++) {
        var address = String(addresses[a]).toLowerCase()
        if (/^0x[0-9a-f]+$/.test(address) && members.indexOf(address) === -1) members.push(address)
      }
      members.sort()
    }
    var key = workspace + "\n" + (grouped && members.length ? members.join(",") : "window:" + i)
    var target = seen[key]
    if (!target) {
      target = { window: client, members: [], grouped: grouped && members.length > 0 }
      targets.push(target)
      seen[key] = target
    }
    target.members.push(client)
    if (target.window.hidden && !client.hidden) target.window = client
  }
  return targets
}

function clientSnapshot(clients) {
  var list = clients instanceof Array ? clients : []
  var windows = {}
  var tiledWindows = {}
  var counts = {}
  var apps = {}
  for (var i = 0; i < list.length; i++) {
    var client = list[i]
    if (!client || client.mapped === false) continue
    var where = workspaceKey(client.workspace)
    if (where === null) continue
    var name = String(client.class || "").trim()
    if (name === "") continue
    apps[name] = true
    if (!windows[where]) windows[where] = {}
    windows[where][name] = (windows[where][name] || 0) + 1
    if (!tiledWindows[where]) tiledWindows[where] = {}
    if (!client.floating) tiledWindows[where][name] = (tiledWindows[where][name] || 0) + 1
  }
  var targets = tiledTargets(list)
  for (i = 0; i < targets.length; i++) {
    var key = workspaceKey(targets[i].window.workspace)
    if (key !== null) counts[key] = (counts[key] || 0) + 1
  }
  return { counts: counts, windows: windows, tiledWindows: tiledWindows, apps: Object.keys(apps).sort() }
}

// The overview's rows: every workspace with a window on it, plus the one in
// view even when it is empty, in the order the strip shows them. Floating
// windows count. A workspace in Omarchy's floating mode holds nothing else,
// and a tiled-only read would leave it out. The picture on each card still
// comes from the tiled count. Read from a client snapshot rather than the
// config, because a layout is a document and what is open right now is not.
function overviewWorkspaces(windows, focused) {
  var map = windows && typeof windows === "object" ? windows : {}
  var rows = []
  var seen = {}
  for (var raw in map) {
    var key = normalizeWorkspaceKey(raw)
    if (key === null || seen[key]) continue
    var apps = workspaceApps(map[raw])
    if (apps.length === 0) continue
    seen[key] = true
    rows.push({ key: key, apps: apps })
  }
  var here = normalizeWorkspaceKey(focused)
  if (here !== null && !seen[here]) rows.push({ key: here, apps: [] })
  rows.sort(function(a, b) { return compareWorkspaceKeys(a.key, b.key) })
  return rows
}

// The lowest workspace number that the overview does not show, for its
// "new workspace" card. Numbers only: a name is something the user gives.
// When `options.block` is set (Omarchy per-monitor workspaces), picks the
// lowest free slot inside that monitor's block of ten.
function freeWorkspace(taken, options) {
  var used = {}
  var list = taken instanceof Array ? taken : []
  for (var i = 0; i < list.length; i++) {
    var key = normalizeWorkspaceKey(list[i])
    if (key !== null) used[key] = true
  }
  var opts = options || {}
  var b = normalizeMonitorBlock(opts.block)
  if (b !== null) {
    var base = b * MONITOR_SLOTS
    for (var s = 1; s <= MONITOR_SLOTS; s++) {
      var id = String(base + s)
      if (!used[id]) return id
    }
    return null
  }
  for (var n = 1; n <= 99; n++) {
    if (!used[String(n)]) return String(n)
  }
  return null
}

// How the overview lays out its cards. A card is a frame at the screen's
// aspect with a caption of fixed height under it. This picks the column count
// that gives the widest card while every card fits in `width` × `height`. A
// tie goes to more columns, because a screen is wider than it is tall. The
// result never scales the grid, so text stays at its real size.
function overviewGrid(count, width, height, options) {
  var o = options || {}
  var n = Math.max(1, Math.floor(Number(count) || 0))
  var aspect = isFiniteNumber(o.aspect) && o.aspect > 0 ? o.aspect : 16 / 9
  var gap = Math.max(0, Number(o.gap) || 0)
  var caption = Math.max(0, Number(o.caption) || 0)
  var maxWidth = isFiniteNumber(o.maxWidth) && o.maxWidth > 0 ? o.maxWidth : Infinity
  var maxColumns = Math.max(1, Math.floor(Number(o.maxColumns) || 5))
  var w = Number(width) || 0
  var h = Number(height) || 0
  var best = null
  for (var columns = 1; columns <= Math.min(n, maxColumns); columns++) {
    var rows = Math.ceil(n / columns)
    var byWidth = (w - gap * (columns - 1)) / columns
    var byHeight = ((h - gap * (rows - 1)) / rows - caption) * aspect
    var cardWidth = Math.max(1, Math.floor(Math.min(maxWidth, byWidth, byHeight)))
    if (!best || cardWidth >= best.cardWidth) {
      best = { columns: columns, rows: rows, cardWidth: cardWidth }
    }
  }
  best.frameHeight = Math.max(1, Math.floor(best.cardWidth / aspect))
  return best
}

// The width over height of a Hyprland monitor as the user sees it. A
// transform of 1, 3, 5 or 7 turns the panel a quarter, so the sides swap.
function monitorAspect(width, height, transform) {
  var w = Number(width)
  var h = Number(height)
  if (!isFiniteNumber(w) || !isFiniteNumber(h) || w <= 0 || h <= 0) return null
  return Number(transform) % 2 === 1 ? h / w : w / h
}

// The apps on one workspace, most windows first, ties by name. A class with
// several windows keeps one row with its count, so three terminals read once
// rather than three times.
function workspaceApps(counts) {
  var out = []
  if (!counts || typeof counts !== "object") return out
  for (var match in counts) {
    var count = Number(counts[match])
    if (!isFiniteNumber(count) || count <= 0) continue
    out.push({ match: String(match), count: count })
  }
  out.sort(function(a, b) {
    if (a.count !== b.count) return b.count - a.count
    return a.match.localeCompare(b.match)
  })
  return out
}

// Numeric workspaces first in number order, named ones after them by name.
// The strip and the overview both sort with this, so the two agree on the
// order and a named workspace never lands between 3 and 4.
function compareWorkspaceKeys(a, b) {
  var an = normalizeWorkspaceId(a)
  var bn = normalizeWorkspaceId(b)
  if (an !== null && bn !== null) return Number(an) - Number(bn)
  if (an !== null) return -1
  if (bn !== null) return 1
  return String(a).localeCompare(String(b))
}

// `monitors` is what `hyprctl -j monitors` prints. It says which part of the
// screen the tiled windows share, so that the gaps do not count as sizes.
function captureClients(clients, workspace, monitors) {
  var key = workspaceKey(workspace)
  if (key === null) return null
  var windows = []
  var area = null
  var list = clients instanceof Array ? clients : []
  for (var i = 0; i < list.length; i++) {
    var client = list[i]
    if (!client || workspaceKey(client.workspace) !== key || !client.at || !client.size) continue
    if (area === null) area = tiledArea(monitors, client.monitor)
    windows.push({ class: client.class, x: client.at[0], y: client.at[1], w: client.size[0], h: client.size[1],
      address: client.address, grouped: client.grouped, hidden: client.hidden, floating: client.floating, mapped: client.mapped })
  }
  return captureLayout(windows, area)
}

// The part of a monitor that the bar and the docks leave free, in the units of
// a window position. Hyprland reports the size of the screen before the scale
// and before the rotation.
function tiledArea(monitors, id) {
  var list = monitors instanceof Array ? monitors : []
  for (var i = 0; i < list.length; i++) {
    var monitor = list[i]
    if (!monitor || monitor.id !== id) continue
    var turned = Number(monitor.transform) % 2 === 1
    var scale = Number(monitor.scale) > 0 ? Number(monitor.scale) : 1
    var taken = monitor.reserved instanceof Array ? monitor.reserved : [0, 0, 0, 0]
    var area = {
      x: Number(monitor.x) + Number(taken[0]), y: Number(monitor.y) + Number(taken[1]),
      w: Number(turned ? monitor.height : monitor.width) / scale - Number(taken[0]) - Number(taken[2]),
      h: Number(turned ? monitor.width : monitor.height) / scale - Number(taken[1]) - Number(taken[3])
    }
    return isFiniteNumber(area.x) && isFiniteNumber(area.y) && area.w > 0 && area.h > 0 ? area : null
  }
  return null
}

// How far a captured divider can be from a round size and still mean it.
var CAPTURE_TOLERANCE = 1

// Sizes that are nearly equal are equal, and a divider close to a round size is
// at that size. `edges` are shares from 0 to 100.
function roundedEdges(edges) {
  var count = edges.length - 1
  var even = edges.every(function(edge, index) {
    return Math.abs(edge - index * 100 / count) <= CAPTURE_TOLERANCE
  })
  return edges.map(function(edge, index) {
    if (even) return index * 100 / count
    var snapped = snapPosition(edge, true, CAPTURE_TOLERANCE)
    // A window has whole pixels, so 55 percent comes back as 54.93.
    return snapped === edge && Math.abs(edge - Math.round(edge)) < 0.15 ? Math.round(edge) : snapped
  })
}

// The groups of boxes that straight lines separate along one axis, from start to
// end. Each group has its share of the region and a region of its own. A line
// may run through the edge of a box, because two splits that a person made by
// hand are not on the same pixel.
function cutBoxes(items, region, along) {
  var start = along
  var size = along === "x" ? "w" : "h"
  var slack = region[size] / 100
  var groups = []
  items.slice().sort(function(a, b) { return a[start] - b[start] }).forEach(function(item) {
    var last = groups[groups.length - 1]
    var end = item[start] + item[size]
    if (last && item[start] < last.end - slack) {
      last.items.push(item)
      last.end = Math.max(last.end, end)
    } else {
      groups.push({ items: [item], start: item[start], end: end })
    }
  })

  // The gap between two windows belongs to both of them.
  var edges = [region[start]]
  for (var i = 1; i < groups.length; i++) edges.push((groups[i - 1].end + groups[i].start) / 2)
  edges.push(region[start] + region[size])
  var shares = roundedEdges(edges.map(function(edge) { return (edge - region[start]) / region[size] * 100 }))

  return groups.map(function(group, index) {
    var own = { x: region.x, y: region.y, w: region.w, h: region.h }
    own[start] = edges[index]
    own[size] = edges[index + 1] - edges[index]
    return { items: group.items, weight: shares[index + 1] - shares[index], region: own }
  })
}

// The windows as slots of parts of pieces, cut in one direction. `order` holds
// the windows from the first place to the last in reading order.
function cutShape(items, region, orientation) {
  var main = orientation === "columns" ? "x" : "y"
  var cross = orientation === "columns" ? "y" : "x"
  var shape = { orientation: orientation, weights: [], cells: [], order: [] }
  cutBoxes(items, region, main).forEach(function(slot) {
    shape.weights.push(slot.weight)
    shape.cells.push(cutBoxes(slot.items, slot.region, cross).map(function(part) {
      var edges = [0]
      cutBoxes(part.items, part.region, main).forEach(function(piece) {
        // A layout has no fourth level. The windows in one more cut stand next
        // to each other, and each of them keeps its area.
        var area = piece.items.reduce(function(sum, item) { return sum + item.w * item.h }, 0)
        piece.items.slice().sort(function(a, b) {
          return a[main] - b[main] || a[cross] - b[cross]
        }).forEach(function(item) {
          edges.push(edges[edges.length - 1] + piece.weight * item.w * item.h / area)
          shape.order.push(item)
        })
      })
      if (edges.length === 2) return part.weight
      var ends = roundedEdges(edges)
      return { weight: part.weight, parts: ends.slice(1).map(function(end, index) { return end - ends[index] }) }
    }))
  })
  return shape
}

// How far the windows are from the places of a layout, as a sum of shares of the
// screen. `order` names the window of each place in reading order.
function captureError(layout, order, region) {
  var rects = slotRects(layout, order.length)
  var numbers = placeNumbers(layout)
  var sum = 0
  order.forEach(function(item, index) {
    var rect = rects[numbers[index] - 1]
    if (!rect) {
      sum += 4
      return
    }
    sum += Math.abs(rect.x - (item.x - region.x) / region.w) + Math.abs(rect.y - (item.y - region.y) / region.h) +
      Math.abs(rect.w - item.w / region.w) + Math.abs(rect.h - item.h / region.h)
  })
  return sum
}

// Read a workspace back into a layout: the shape the windows are already in,
// plus a pin for every app saying which place it was in.
//
// The columns and rows that people build by hand come back as they are, up to
// three cuts deep. Everything else is an approximation, and one that you can
// drag is worth more than a refusal.
//
// `windows` are `{ class, x, y, w, h }` in any consistent unit. `area` is the
// part of the screen that they share. Without it, or when the windows leave a
// side of it free, the box around them counts as the screen.
function captureLayout(windows, area) {
  var items = []
  var list = tiledTargets(windows)
  var appearances = {}
  var groups = {}
  var i, j
  for (i = 0; i < list.length; i++) {
    var target = list[i]
    var raw = target.window
    if (!raw) continue
    var box = {
      match: normalizeAppMatch(raw.class), address: String(raw.address || ""),
      x: Number(raw.x), y: Number(raw.y), w: Number(raw.w), h: Number(raw.h)
    }
    if (box.match === null) continue
    if (!isFiniteNumber(box.x) || !isFiniteNumber(box.y)) continue
    if (!isFiniteNumber(box.w) || !isFiniteNumber(box.h) || box.w <= 0 || box.h <= 0) continue
    box.apps = []
    for (j = 0; j < target.members.length; j++) {
      var name = normalizeAppMatch(target.members[j].class)
      if (name === null) continue
      if (box.apps.indexOf(name) === -1) {
        box.apps.push(name)
        appearances[name] = (appearances[name] || 0) + 1
      }
      if (target.grouped) groups[name] = (groups[name] || 0) + 1
    }
    items.push(box)
  }
  if (items.length === 0) return null

  // A layout has a limited number of places. The largest windows get them.
  if (items.length > MAX_SLOTS) {
    items = items.slice().sort(function(a, b) { return b.w * b.h - a.w * a.h }).slice(0, MAX_SLOTS)
  }

  var region = captureRegion(items, area)
  var best = null
  var shapes = [cutShape(items, region, "columns"), cutShape(items, region, "rows")]
  for (i = 0; i < shapes.length; i++) {
    var layout = normalizeLayout({
      id: "captured",
      name: "Captured",
      orientation: shapes[i].orientation,
      weights: shapes[i].weights,
      cells: shapes[i].cells,
      // The shape was read off a full workspace: it should stay that shape when
      // a window closes rather than reflowing into something else.
      underfill: "hold"
    })
    // Both directions can say the same. Then the one with more slots reads
    // better, and columns come first, as in the rest of the plugin.
    var error = captureError(layout, shapes[i].order, region) - layout.weights.length / 1000
    if (best === null || error < best.error - 0.0001) {
      best = { layout: layout, order: shapes[i].order, error: error }
    }
  }

  var numbers = placeNumbers(best.layout)
  var pins = {}
  var windowsByPlace = []
  for (i = 0; i < best.order.length && i < numbers.length; i++) {
    windowsByPlace[numbers[i] - 1] = best.order[i].address
    for (j = 0; j < best.order[i].apps.length; j++) {
      var key = best.order[i].apps[j]
      if (!pins[key]) pins[key] = []
      if (pins[key].indexOf(numbers[i]) === -1) pins[key].push(numbers[i])
    }
  }
  for (var match in pins) pins[match].sort(function(a, b) { return a - b })

  for (var app in groups) {
    if (appearances[app] !== 1 || !pins[app]) delete groups[app]
  }
  return { layout: best.layout, pins: pins, groups: groups, windows: windowsByPlace }
}

// The box that the windows divide between them. A side that is close to the edge
// of the tiled area is that edge: only the outer gap is between the two.
function captureRegion(items, area) {
  var left = Math.min.apply(null, items.map(function(item) { return item.x }))
  var top = Math.min.apply(null, items.map(function(item) { return item.y }))
  var right = Math.max.apply(null, items.map(function(item) { return item.x + item.w }))
  var bottom = Math.max.apply(null, items.map(function(item) { return item.y + item.h }))
  if (area) {
    var near = 0.06
    if (Math.abs(left - area.x) < area.w * near) left = area.x
    if (Math.abs(top - area.y) < area.h * near) top = area.y
    if (Math.abs(area.x + area.w - right) < area.w * near) right = area.x + area.w
    if (Math.abs(area.y + area.h - bottom) < area.h * near) bottom = area.y + area.h
  }
  return { x: left, y: top, w: right - left, h: bottom - top }
}

// --------------------------------------------------------------------- lua

var LAYOUT_PREFIX = "omarchy-wsl-"

function luaLayoutName(id) {
  return LAYOUT_PREFIX + slugify(id)
}

// What a workspace rule's `layout` field should say: builtins pass through
// under their own name, ours get the `lua:` prefix Hyprland uses to look up
// layouts registered from Lua.
function luaLayoutRef(id) {
  return isBuiltin(id) ? String(id) : "lua:" + luaLayoutName(id)
}

function luaString(value) {
  return '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'
}

function luaNumber(value) {
  var n = Number(value)
  if (!isFiniteNumber(n)) return "0"
  return String(round2(n))
}

// The layout engine, in Lua. Kept as one string so the generated file, the
// live-preview payload, and the cross-check test all run byte-identical code.
//
// `wsl_rects` is a line-for-line port of slotRects(); tests/model.test.js runs
// this through the `lua` interpreter and diffs it against the JS.
// The Lua form of normalizeWorkspaceKey for a live workspace. A field that the
// running Hyprland does not have can raise an error, so each read is protected.
var LUA_WORKSPACE_KEY = [
  'local function workspace_key(workspace)',
  '  if not workspace then return nil end',
  '  local function read(field)',
  '    local ok, value = pcall(function() return workspace[field] end)',
  '    if ok then return value end',
  '  end',
  '  if read("special") then return nil end',
  '  local id = tonumber(read("id"))',
  '  if id and id >= 0 then return tostring(id) end',
  '  local name = read("addressable_name") or read("name")',
  '  if name and name ~= "" then return "name:" .. tostring(name) end',
  '  return nil',
  'end'
].join("\n")

var LUA_RUNTIME = [
  'local W = _G.__omarchy_wsl',
  'if not W then W = { registered = {}, rules = {} }; _G.__omarchy_wsl = W end',
  '-- Added after the first release: a compositor still running the older',
  '-- runtime has a W without this table, and reload must not lose its rules.',
  'W.app_rules = W.app_rules or {}',
  'W.owned = W.owned or {}',
  'W.originals = W.originals or {}',
  'W.specs = {}',
  '-- The layout that a drag edits, for a workspace that does not run it yet.',
  'W.staged = nil',
  '-- workspace -> class -> the places that class wants there. Per workspace,',
  '-- because the same app pinned to slot 1 of one workspace must not claim',
  '-- slot 1 of every other workspace it happens to open on.',
  'W.slots = {}',
  'W.old_groups = W.groups or {}',
  'W.groups = {}',
  '-- workspace -> tab key -> the windows that had a chance to join, by window_id.',
  'W.collected = W.collected or {}',
  'W.grouping, W.tab_timer = false, nil',
  '',
  '-- The selector of a live workspace, in the form that the W.set_slot calls',
  '-- below use. A named workspace has a negative id, or none since Hyprland 0.57.',
  LUA_WORKSPACE_KEY,
  '',
  '-- Disable the old follow hook during a live upgrade.',
  'W.follow_window = function() end',
  '',
  'local function live_workspace(ws)',
  '  local ok, live = pcall(function() return hl.get_workspace(ws) end)',
  '  return ok and live or nil',
  'end',
  '',
  '-- Tab groups. Windows with the same tab key on a workspace are one group. Apps',
  '-- that share a place have the number of that place as their key, and an app',
  '-- without a place has a key of its own. `false` is an app without tabs, on a',
  '-- workspace where other apps have them. With the tabbed layout, all windows',
  '-- belong together.',
  'local ALL = true',
  '',
  'function W.set_group(ws, class, key)',
  '  W.groups[ws] = W.groups[ws] or {}',
  '  W.groups[ws][class] = key',
  'end',
  '',
  '-- The layout has to run, too: Super+L can replace it before this file knows.',
  'function W.is_tabbed(ws)',
  '  local owned = W.owned[ws]',
  '  if not owned or not owned.tabbed then return false end',
  '  local live = live_workspace(ws)',
  '  return live ~= nil and live.tiled_layout == owned.layout',
  'end',
  '',
  'local function can_group()',
  '  return not W.grouping and hl.get_windows and hl.dsp.group and type(hl.dsp.group.toggle) == "function"',
  'end',
  '',
  '-- Hyprland moves the pointer to a window that gets the focus or trades places.',
  '-- The user did not move it, so it goes back.',
  'local function hold_pointer(work)',
  '  local ok, from = pcall(function() return hl.get_cursor_pos() end)',
  '  work()',
  '  if not ok or not from then return end',
  '  pcall(function()',
  '    local to = hl.get_cursor_pos()',
  '    if to.x ~= from.x or to.y ~= from.y then',
  '      hl.dispatch(hl.dsp.cursor.move({ x = from.x, y = from.y }))',
  '    end',
  '  end)',
  'end',
  '',
  '-- Each change of a group starts the layout again, so only one runs at a time.',
  '-- Hyprland drops the focus of a window that is not the tab in front, also when',
  '-- that takes only a moment.',
  'local function change_groups(work)',
  '  local focused = hl.get_active_window and hl.get_active_window()',
  '  W.grouping = true',
  '  local ok, err = pcall(work, focused)',
  '  if focused and hl.get_active_window() ~= focused then',
  '    hold_pointer(function()',
  '      pcall(function() hl.dispatch(hl.dsp.focus({ window = focused })) end)',
  '    end)',
  '  end',
  '  W.grouping = false',
  '  if not ok then error(err, 0) end',
  'end',
  '',
  '-- A group that the user locked, or that refuses windows, stays as it is.',
  'local function is_open(group)',
  '  return group ~= nil and not group.locked and not group.denied',
  'end',
  '',
  '-- A new window can get the address of a closed one, but never its stable id.',
  'local function window_id(win) return win.stable_id or win.address end',
  '',
  '-- Out of its tab group. Hyprland 0.55 cannot do that, so the window stays.',
  'local function take_out(win)',
  '  return pcall(function() win.group:remove(win) end)',
  'end',
  '',
  '-- Put the windows with one tab key into one group. The tab in front stays in',
  '-- front.',
  'function W.join_tabs(ws, key)',
  '  if not key or not can_group() then return end',
  '  local keys = W.groups[ws] or {}',
  '  local function belongs(win) return key == ALL or keys[win.class] == key end',
  '  -- How well a group can take the windows, or 0. A group with an app of another',
  '  -- key is the work of the user. One that also has an app without a key takes',
  '  -- new windows, but the windows in it do not move to another group.',
  '  local function rank(group, focused)',
  '    if not is_open(group) then return 0 end',
  '    local best = focused and focused.group == group and 3 or 2',
  '    for _, member in ipairs(group.members) do',
  '      if not belongs(member) then',
  '        if keys[member.class] then return 0 end',
  '        best = 1',
  '      end',
  '    end',
  '    return best',
  '  end',
  '  change_groups(function(focused)',
  '    W.collected[ws] = W.collected[ws] or {}',
  '    local known, seen = W.collected[ws][key] or {}, {}',
  '    local loose, windows, group, best = {}, {}, nil, 0',
  '    for _, win in ipairs(hl.get_windows()) do',
  '      if win.mapped and not win.floating and workspace_key(win.workspace) == ws and belongs(win) then',
  '        local fits = win.group and rank(win.group, focused)',
  '        if fits ~= 0 then seen[window_id(win)] = true end',
  '        if not fits then loose[#loose + 1] = win',
  '        elseif fits > 1 then windows[#windows + 1] = win end',
  '        if fits and fits > best then group, best = win.group, fits end',
  '      end',
  '    end',
  '    W.collected[ws][key] = seen',
  '    -- Super+G took all tabs apart. The next Super+G makes a group again, and',
  '    -- then they all come back.',
  '    if not group then',
  '      for _, win in ipairs(loose) do',
  '        if known[window_id(win)] then seen.apart = true return end',
  '      end',
  '    end',
  '    -- Hyprland moves a group as a whole. So a window that the user took out of',
  '    -- the tabs stays out, and can go to another workspace alone.',
  '    for _, win in ipairs(loose) do',
  '      if known.apart or not known[window_id(win)] then windows[#windows + 1] = win end',
  '    end',
  '    if #windows == 0 then return end',
  '    local front = group and group.current',
  '    if not group then',
  '      -- The window that had the focus last.',
  '      front = windows[1]',
  '      for _, win in ipairs(windows) do',
  '        if (win.focus_history_id or 0) < (front.focus_history_id or 0) then front = win end',
  '      end',
  '      hl.dispatch(hl.dsp.group.toggle({ window = windows[1] }))',
  '      group = windows[1].group',
  '      if not group then return end',
  '    end',
  '    for _, win in ipairs(windows) do',
  '      -- Hyprland can refuse a window. That one keeps a place of its own.',
  '      if win.group ~= group then pcall(function() group:add(win) end) end',
  '    end',
  '    if focused and focused.group == group then front = focused end',
  '    if not front or group.current == front then return end',
  '    for index, member in ipairs(group.members) do',
  '      if member == front then',
  '        hl.dispatch(hl.dsp.group.active({ window = front, index = index }))',
  '        return',
  '      end',
  '    end',
  '  end)',
  'end',
  '',
  '-- These apps leave the group that they are in. Other apps keep it, and it also',
  '-- stays when all apps in it have the same key.',
  'function W.leave_tabs(ws, leaves)',
  '  if not can_group() or W.is_tabbed(ws) then return end',
  '  local keys = W.groups[ws] or {}',
  '  change_groups(function()',
  '    for _, win in ipairs(hl.get_windows()) do',
  '      if leaves[win.class] and is_open(win.group) and workspace_key(win.workspace) == ws then',
  '        local together, others = keys[win.class], false',
  '        for _, member in ipairs(win.group.members) do',
  '          if keys[member.class] ~= keys[win.class] then together = false end',
  '          if not leaves[member.class] then others = true end',
  '        end',
  '        if not together and others then take_out(win)',
  '        elseif not together then hl.dispatch(hl.dsp.group.toggle({ window = win })) end',
  '      end',
  '    end',
  '  end)',
  'end',
  '',
  '-- Hyprland opens a window as a tab of the group that has the focus. An app that',
  '-- has a place or tabs of its own goes there instead. On a workspace with tabs,',
  '-- each app of the document does, or a launch puts all of them in one group.',
  'function W.leave_strangers(ws, win)',
  '  local keys, slots = W.groups[ws] or {}, W.slots[ws] or {}',
  '  local key = keys[win.class]',
  '  if not can_group() or not is_open(win.group) or (key == nil and not slots[win.class]) then return end',
  '  local strangers = false',
  '  for _, member in ipairs(win.group.members) do',
  '    if member ~= win then',
  '      if member.class == win.class or (key and keys[member.class] == key) then return end',
  '      strangers = true',
  '    end',
  '  end',
  '  if strangers then change_groups(function() take_out(win) end) end',
  'end',
  '',
  '-- Another layout shows the windows of a tabbed workspace side by side again.',
  'function W.split_tabs(ws)',
  '  if not can_group() then return end',
  '  change_groups(function()',
  '    for _, win in ipairs(hl.get_windows()) do',
  '      if is_open(win.group) and workspace_key(win.workspace) == ws then',
  '        hl.dispatch(hl.dsp.group.toggle({ window = win }))',
  '      end',
  '    end',
  '  end)',
  'end',
  '',
  'local function any_tabbed()',
  '  for _, owned in pairs(W.owned) do',
  '    if owned.tabbed then return true end',
  '  end',
  '  return false',
  'end',
  '',
  'function W.restore_groups()',
  '  for ws, classes in pairs(W.groups) do',
  '    if not W.is_tabbed(ws) then',
  '      local done = {}',
  '      for _, key in pairs(classes) do',
  '        if not done[key] then W.join_tabs(ws, key) end',
  '        done[key] = true',
  '      end',
  '    end',
  '  end',
  '  for ws in pairs(W.owned) do',
  '    if W.is_tabbed(ws) then W.join_tabs(ws, ALL) end',
  '  end',
  'end',
  '',
  '-- The same a moment later. A layout callback must not change a group, and a new',
  '-- layout runs only after this file is done.',
  'function W.schedule_tabs()',
  '  if W.grouping or W.tab_timer or not hl.timer then return end',
  '  if not next(W.groups) and not any_tabbed() then return end',
  '  W.tab_timer = hl.timer(function()',
  '    W.tab_timer = nil',
  '    W.restore_groups()',
  '  end, { timeout = 1, type = "oneshot" })',
  'end',
  '',
  'function W.start_groups()',
  '  -- What the last file said, for the apps that have other tabs now, or none.',
  '  for ws, before in pairs(W.old_groups) do',
  '    local now, leaves = W.groups[ws] or {}, {}',
  '    for class, key in pairs(before) do',
  '      if key and now[class] ~= key then leaves[class] = true end',
  '    end',
  '    if next(leaves) then W.leave_tabs(ws, leaves) end',
  '  end',
  '  W.old_groups = {}',
  '  for ws, memory in pairs(W.collected) do',
  '    local used = { [ALL] = W.owned[ws] and W.owned[ws].tabbed or nil }',
  '    for _, key in pairs(W.groups[ws] or {}) do used[key] = true end',
  '    for key in pairs(memory) do',
  '      if not used[key] then memory[key] = nil end',
  '    end',
  '  end',
  '',
  '  for _, subscription in ipairs(W.group_subscriptions or {}) do',
  '    pcall(function() subscription:remove() end)',
  '  end',
  '  W.group_subscriptions = {}',
  '  if (next(W.groups) or next(W.slots) or any_tabbed()) and type(hl.on) == "function" then',
  '    local function arrived(win, opens)',
  '      W.schedule_tabs()',
  '      local ws = win and workspace_key(win.workspace)',
  '      if not ws or W.is_tabbed(ws) then return end',
  '      if opens then W.leave_strangers(ws, win) end',
  '      W.join_tabs(ws, W.groups[ws] and W.groups[ws][win.class])',
  '    end',
  '    local function opened(win) arrived(win, true) end',
  '    W.group_subscriptions = { hl.on("window.open", opened), hl.on("window.class", opened),',
  '      hl.on("window.move_to_workspace", function(win) arrived(win, false) end),',
  '      -- Hyprland has no event for Super+G, but it reads the rules again.',
  '      hl.on("window.update_rules", function(win)',
  '        local keys = win and W.groups[workspace_key(win.workspace) or ""]',
  '        if keys and keys[win.class] then W.schedule_tabs() end',
  '      end) }',
  '  end',
  '  W.restore_groups()',
  '  W.schedule_tabs()',
  'end',
  '',
  'local function normalize(weights)',
  '  local total = 0',
  '  for i = 1, #weights do total = total + weights[i] end',
  '  local out = {}',
  '  if total <= 0 then',
  '    for i = 1, #weights do out[i] = 100 / #weights end',
  '    return out',
  '  end',
  '  for i = 1, #weights do out[i] = weights[i] * 100 / total end',
  '  return out',
  'end',
  '',
  '-- A part is either a plain cross weight or a table saying how wide it is and',
  '-- how it is cut along the grain again.',
  'local function part_weight(part)',
  '  if type(part) == "table" then return part.weight end',
  '  return part',
  'end',
  '',
  'local function part_split(part)',
  '  if type(part) == "table" and part.parts then return part.parts end',
  '  return {}',
  'end',
  '',
  'local function part_pieces(part)',
  '  local split = part_split(part)',
  '  if #split > 1 then return #split end',
  '  return 1',
  'end',
  '',
  '-- Even parts for a slot: what overflow stacking falls back to when it adds',
  '-- parts to a slot whose ratio was drawn for fewer of them.',
  'local function even_cell(count)',
  '  local out = {}',
  '  for i = 1, count do out[i] = 100 / count end',
  '  return out',
  'end',
  '',
  'local function orient(orientation, main_offset, main_size, cross_offset, cross_size)',
  '  if orientation == "rows" then',
  '    return { cross_offset, main_offset, cross_size, main_size }',
  '  end',
  '  return { main_offset, cross_offset, main_size, cross_size }',
  'end',
  '',
  'local function grid_rects(spec, n)',
  '  local columns',
  '  if spec.grid_columns and spec.grid_columns > 0 then',
  '    columns = math.min(spec.grid_columns, n)',
  '  else',
  '    columns = math.ceil(math.sqrt(n))',
  '  end',
  '  local rows = math.ceil(n / columns)',
  '  local rects = {}',
  '  for row = 0, rows - 1 do',
  '    local first = row * columns',
  '    local in_row = math.min(columns, n - first)',
  '    for col = 0, in_row - 1 do',
  '      local right = (col == in_row - 1) and 1 or (col + 1) / in_row',
  '      local bottom = (row == rows - 1) and 1 or (row + 1) / rows',
  '      rects[#rects + 1] = { col / in_row, row / rows, right - col / in_row, bottom - row / rows }',
  '    end',
  '  end',
  '  return rects',
  'end',
  '',
  '-- `spec.numbers` has the number of each place in reading order. A window that',
  '-- arrives when all places are taken gets the next number, so the windows that',
  '-- are open stay where they are.',
  'local function ratio_rects(spec, n)',
  '  local weights = spec.weights',
  '  local counts = spec.cells',
  '  local k = #weights',
  '  local base = 0',
  '  for i = 1, k do',
  '    for j = 1, #counts[i] do base = base + part_pieces(counts[i][j]) end',
  '  end',
  '  -- A layout with a split slot was drawn in two dimensions and holds: there',
  '  -- is no sensible way to grow one of its halves into the missing window.',
  '  local rescale = n < base and spec.underfill == "rescale" and base == k',
  '',
  '  local primary, subs, labels = {}, {}, {}',
  '  local seen = 0',
  '  for i = 1, k do',
  '    local own = {}',
  '    for j = 1, #counts[i] do',
  '      for _ = 1, part_pieces(counts[i][j]) do',
  '        seen = seen + 1',
  '        own[#own + 1] = spec.numbers[seen]',
  '      end',
  '    end',
  '    if not rescale or own[1] <= n then',
  '      primary[#primary + 1] = weights[i]',
  '      subs[#subs + 1] = counts[i]',
  '      labels[#labels + 1] = own',
  '    end',
  '  end',
  '',
  '  if spec.overflow == "extend" then',
  '    for number = base + 1, n do',
  '      primary[#primary + 1] = weights[k]',
  '      subs[#subs + 1] = { 100 }',
  '      labels[#labels + 1] = { number }',
  '    end',
  '  elseif n > base then',
  '    local at = (spec.overflow == "first") and 1 or k',
  '    for number = base + 1, n do labels[at][#labels[at] + 1] = number end',
  '    subs[at] = even_cell(#labels[at])',
  '  end',
  '',
  '  primary = normalize(primary)',
  '',
  '  local rects = {}',
  '  local offset = 0',
  '  for slot = 1, #primary do',
  '    local size = primary[slot] / 100',
  '    if slot == #primary then size = 1 - offset end',
  '    local list = subs[slot]',
  '    local weights_of = {}',
  '    for s = 1, #list do weights_of[s] = part_weight(list[s]) end',
  '    local parts = normalize(weights_of)',
  '    local crossed = 0',
  '    local at = 0',
  '    for s = 1, #parts do',
  '      local sub_size = parts[s] / 100',
  '      if s == #parts then sub_size = 1 - crossed end',
  '      local split = part_split(list[s])',
  '      if #split > 1 then',
  '        -- The part is cut again, back along the grain.',
  '        local inner = normalize(split)',
  '        local run = 0',
  '        for q = 1, #inner do',
  '          local inner_size = size * inner[q] / 100',
  '          if q == #inner then inner_size = size - run end',
  '          at = at + 1',
  '          rects[labels[slot][at]] = orient(spec.orientation, offset + run, inner_size, crossed, sub_size)',
  '          run = run + inner_size',
  '        end',
  '      else',
  '        at = at + 1',
  '        rects[labels[slot][at]] = orient(spec.orientation, offset, size, crossed, sub_size)',
  '      end',
  '      crossed = crossed + sub_size',
  '    end',
  '    offset = offset + size',
  '  end',
  '',
  '  -- Under "hold" there are more places than windows, and the empty ones have',
  '  -- the last numbers.',
  '  for number = n + 1, base do rects[number] = nil end',
  '  return rects',
  'end',
  '',
  'function W.rects(spec, n)',
  '  if n <= 0 then return {} end',
  '  if spec.kind == "grid" then return grid_rects(spec, n) end',
  '  return ratio_rects(spec, n)',
  'end',
  '',
  '-- The places that a window wants. A tab group wants those of its first app with',
  '-- tabs, or of its first app with a place. So it does not move when another tab',
  '-- comes to the front.',
  'local function wanted(win)',
  '  local ws = workspace_key(win.workspace)',
  '  local here, keys = W.slots[ws], W.groups[ws] or {}',
  '  if not here then return nil end',
  '  if not win.group then return here[win.class] end',
  '  local first = nil',
  '  for _, member in ipairs(win.group.members) do',
  '    local places = here[member.class]',
  '    if places and keys[member.class] then return places end',
  '    first = first or places',
  '  end',
  '  return first',
  'end',
  '',
  '-- Which rect each window takes. W.rects hands them back by number, the one',
  '-- that the canvas shows, so a targeted class is simply an index into that',
  '-- list, and everyone else keeps the order Hyprland handed them in, filling',
  '-- whatever is left.',
  '--',
  '-- A class holds a *list* of slots, so a second window of the same app takes',
  '-- the next place on its list rather than fighting the first for one.',
  '--',
  '-- A slot nobody can have right now (a 3 with two windows open) is skipped',
  '-- rather than held empty: the window falls back to its normal place.',
  'function W.assign(targets, n)',
  '  local out, taken = {}, {}',
  '  for i = 1, n do',
  '    local win = targets[i].window',
  '    local ok, wants = pcall(function() return win and wanted(win) end)',
  '    if ok and wants then',
  '      for k = 1, #wants do',
  '        local want = wants[k]',
  '        if want >= 1 and want <= n and not taken[want] then',
  '          out[i] = want',
  '          taken[want] = true',
  '          break',
  '        end',
  '      end',
  '    end',
  '  end',
  '  local free = 1',
  '  for i = 1, n do',
  '    if not out[i] then',
  '      while taken[free] do free = free + 1 end',
  '      out[i] = free',
  '      taken[free] = true',
  '    end',
  '  end',
  '  return out',
  'end',
  '',
  'local function workspace_of(targets)',
  '  local ok, ws = pcall(function() return workspace_key(targets[1].window.workspace) end)',
  '  return ok and ws or nil',
  'end',
  '',
  '-- Which window is in which place, per workspace, for a swap from the canvas.',
  'function W.remember(ws, targets, pick)',
  '  pcall(function()',
  '    if not ws then return end',
  '    W.windows = W.windows or {}',
  '    W.windows[ws] = {}',
  '    for i = 1, #targets do',
  '      local win = targets[i].window',
  '      if win then W.windows[ws][pick[i]] = win.address end',
  '    end',
  '  end)',
  'end',
  '',
  'function W.trade(a, b)',
  '  pcall(function()',
  '    hl.dispatch(hl.dsp.window.swap({ window = "address:" .. a, target = "address:" .. b }))',
  '  end)',
  'end',
  '',
  'function W.swap_windows(ws, a, b)',
  '  local here = W.windows and W.windows[ws]',
  '  if not here or not here[a] or not here[b] then return end',
  '  hold_pointer(function() W.trade(here[a], here[b]) end)',
  'end',
  '',
  '-- Put each window in the place that it had before a capture. The pins cannot do',
  '-- that for two windows of one app. `seats` lists the addresses by place.',
  'function W.arrange(ws, seats)',
  '  local now = {}',
  '  for place, address in pairs(W.windows and W.windows[ws] or {}) do now[place] = address end',
  '  hold_pointer(function()',
  '    for place = 1, #seats do',
  '      for other, address in pairs(now) do',
  '        if address == seats[place] and other ~= place and now[place] then',
  '          W.trade(now[place], address)',
  '          now[place], now[other] = address, now[place]',
  '          break',
  '        end',
  '      end',
  '    end',
  '  end)',
  'end',
  '',
  '-- Convert fractions to pixels by rounding the *edges*, not the sizes, so',
  '-- neighbouring windows always share an exact boundary and no seam of dead',
  '-- pixels opens up between them.',
  'function W.place(id, ctx)',
  '  local n = #ctx.targets',
  '  if n == 0 then return end',
  '  local ws = workspace_of(ctx.targets)',
  '  local staged = W.staged and W.staged.workspace == ws and W.specs[W.staged.id]',
  '  local spec = staged or W.specs[id]',
  '  if not spec then return end',
  '  if spec.kind == "tabbed" then W.schedule_tabs() end',
  '  local a = ctx.area',
  '  local rects = W.rects(spec, n)',
  '  local pick = W.assign(ctx.targets, n)',
  '  W.remember(ws, ctx.targets, pick)',
  '  for i = 1, n do',
  '    local r = rects[pick[i]]',
  '    if r then',
  '      local x0 = math.floor(a.w * r[1] + 0.5)',
  '      local y0 = math.floor(a.h * r[2] + 0.5)',
  '      local x1 = math.floor(a.w * (r[1] + r[3]) + 0.5)',
  '      local y1 = math.floor(a.h * (r[2] + r[4]) + 0.5)',
  '      ctx.targets[i]:place({ x = a.x + x0, y = a.y + y0, w = x1 - x0, h = y1 - y0 })',
  '    end',
  '  end',
  'end',
  '',
  '-- Hyprland refuses a second registration under the same name, and this file',
  '-- is re-run on every config reload, so registration is remembered for the',
  '-- life of the compositor. Behaviour still updates: the closure reads',
  '-- W.specs, which the reload has just replaced.',
  'function W.register(id)',
  '  local name = ' + luaString(LAYOUT_PREFIX) + ' .. id',
  '  if W.registered[name] then return end',
  '  W.registered[name] = true',
  '  hl.layout.register(name, {',
  '    recalculate = function(ctx) W.place(id, ctx) end,',
  '    layout_msg = function(ctx, msg)',
  '      if ctx then W.place(id, ctx) end',
  '      return true',
  '    end,',
  '  })',
  'end',
  '',
  '-- Workspace rules are keyed by selector. Reissuing the same selector updates',
  '-- the existing rule in place, preserving fields such as monitor, persistent,',
  '-- and enabled.',
  'function W.begin_workspaces()',
  '  W.seen = {}',
  'end',
  '',
  '-- The mode that Omarchy keeps for a workspace: the one from Super+L, or else its',
  '-- default. Omarchy keeps both in files, so this reads the same files.',
  'local function omarchy_mode(ws)',
  '  local state = os.getenv("XDG_STATE_HOME") or (os.getenv("HOME") or "") .. "/.local/state"',
  '  local function read(name, key)',
  '    local file = io.open(state .. "/omarchy/workspace-layouts/" .. name .. ".lua", "r")',
  '    if not file then return nil end',
  '    -- One byte above the limit is enough to see that the file is too large.',
  '    local text = file:read(' + (MAX_TOGGLE_BYTES + 1) + ') or ""',
  '    file:close()',
  '    if #text > ' + MAX_TOGGLE_BYTES + ' then return nil end',
  '    return text:match(key .. \' = "([%a:_-]+)"\')',
  '  end',
  '  return ws:match("^%d+$") and read(ws, "mode") or read("default", "default")',
  'end',
  '',
  '-- The layout of a workspace that nobody claims. Floating is not a layout, and',
  '-- Hyprland then has its own default below it.',
  'local function omarchy_layout(ws)',
  '  local mode = omarchy_mode(ws)',
  '  if mode and mode ~= "floating" then return mode end',
  '  local ok, default = pcall(function() return hl.get_config("general.layout") end)',
  '  return ok and default or "dwindle"',
  'end',
  '',
  '-- What another rule gave a workspace before this file claimed it, such as one in',
  '-- the Hyprland config of the user. Nil when Omarchy decides, because its mode can',
  '-- change until this file lets go. After a reload the workspace still shows the',
  '-- claimed layout, and a rule without a record is from a release before 1.5.',
  '-- Neither of them tells what was there before.',
  'local function layout_before(ws, live, layout)',
  '  local saved = live and live.id and W.originals[live.id] or nil',
  '  if saved and saved.workspace == live then return saved.layout end',
  '  if W.owned[ws] then return W.owned[ws].previous end',
  '  local current = live and live.tiled_layout or ""',
  '  local claimed = W.rules[ws] or current == layout or current:sub(1, 16) == ' + luaString("lua:" + LAYOUT_PREFIX),
  '  if current ~= "" and not claimed and current ~= omarchy_layout(ws) then return current end',
  '  return nil',
  'end',
  '',
  '-- Omarchy can float a whole workspace, with Super+L or as the default for all',
  '-- of them. No layout shows on such a workspace, so a claim ends the mode, and',
  '-- W.let_go starts it again.',
  'local function set_floating(ws, on)',
  '  if not ws:match("^%d+$") or omarchy_mode(ws) ~= "floating" then return end',
  '  if type(o) ~= "table" or type(o.workspace_mode) ~= "function" then return end',
  '  pcall(o.workspace_mode, { workspace = ws, mode = on and "floating" or "dwindle" })',
  'end',
  '',
  'function W.set_workspace(ws, layout)',
  '  W.seen = W.seen or {}',
  '  W.seen[ws] = true',
  '  local owned = W.owned[ws]',
  '  if not owned then set_floating(ws, false) end',
  '  local live = live_workspace(ws)',
  '  local previous = layout_before(ws, live, layout)',
  '  local spec = layout:sub(1, 16) == ' + luaString("lua:" + LAYOUT_PREFIX) + ' and W.specs[layout:sub(17)]',
  '  local tabbed = spec and spec.kind == "tabbed" or false',
  '  if owned and owned.tabbed and not tabbed then W.split_tabs(ws) end',
  '  W.owned[ws] = { layout = layout, previous = previous, workspace = live, tabbed = tabbed }',
  '  -- Older Hyprland releases keep the id of a named workspace through a rename.',
  '  if live and live.id and ws:sub(1, 5) == "name:" then',
  '    W.originals[live.id] = { workspace = live, layout = previous }',
  '  end',
  '  W.rules[ws] = hl.workspace_rule({ workspace = ws, layout = layout })',
  'end',
  '',
  '-- Let go of a workspace. A rule keeps its layout until another one replaces it,',
  '-- so the layout from before goes back in by name. The workspace gets what a reload',
  '-- gives it. A layout that somebody else set in the meantime stays.',
  'function W.let_go(ws)',
  '  local owned = W.owned[ws]',
  '  if not owned then return end',
  '  local live = live_workspace(ws)',
  '  if not live or live.tiled_layout == owned.layout then',
  '    hl.workspace_rule({ workspace = ws, layout = owned.previous or omarchy_layout(ws) })',
  '    set_floating(ws, true)',
  '  end',
  '  if owned.tabbed then W.split_tabs(ws) end',
  '  W.owned[ws] = nil',
  '  W.rules[ws] = nil',
  'end',
  '',
  '-- Let go of each workspace that is no longer in the list. Releases before 1.5',
  '-- gave a rule to each numbered workspace and kept no record of it. Without this,',
  '-- the layout of Omarchy came back only with the next reload.',
  'function W.finish_workspaces()',
  '  for ws in pairs(W.owned) do',
  '    if not W.seen[ws] then W.let_go(ws) end',
  '  end',
  '  for ws in pairs(W.rules) do',
  '    if not W.owned[ws] then',
  '      hl.workspace_rule({ workspace = ws, layout = omarchy_layout(ws) })',
  '      W.rules[ws] = nil',
  '    end',
  '  end',
  '  for id, original in pairs(W.originals) do',
  '    local claimed = false',
  '    for _, owned in pairs(W.owned) do',
  '      if owned.workspace == original.workspace then claimed = true; break end',
  '    end',
  '    if not claimed then W.originals[id] = nil end',
  '  end',
  'end',
  '',
  '-- App pins, as window rules. Unlike a workspace rule there is no fixed set',
  '-- of keys to overwrite — a pin the user deleted simply is not in the new',
  '-- file — so every rule this plugin owns is retired before the current set',
  '-- is installed, and the table is rebuilt from scratch.',
  'function W.reset_apps()',
  '  for _, rule in pairs(W.app_rules) do',
  '    pcall(function() rule:set_enabled(false) end)',
  '  end',
  '  W.app_rules = {}',
  'end',
  '',
  '-- Window rules place apps silently. An explicit launch can focus its workspace first.',
  'function W.set_slot(ws, class, slots)',
  '  if not W.slots[ws] then W.slots[ws] = {} end',
  '  W.slots[ws][class] = slots',
  'end',
  '',
  'function W.set_app(match, pattern, ws)',
  '  W.app_rules[match] = hl.window_rule({',
  '    name = "omarchy-wsl-pin-" .. match,',
  '    match = { class = pattern },',
  '    workspace = ws .. " silent",',
  '  })',
  'end',
  '',
  '-- Nothing re-tiles a workspace just because its spec changed, so ask the',
  '-- active layout to lay itself out again. Errors on a workspace running a',
  '-- built-in layout, which has no idea what this message means.',
  'function W.relayout()',
  '  pcall(function()',
  '    local ws = hl.get_active_workspace()',
  '    local layout = ws and ws.tiled_layout or ""',
  '    if layout:sub(1, 16) == "lua:omarchy-wsl-" then',
  '      hl.dispatch(hl.dsp.layout("relayout"))',
  '    end',
  '  end)',
  'end'
].join("\n")

// The `W.specs[id] = {...}` line for one layout. Small enough to push on every
// frame of a drag, which is what makes the live preview live.
function layoutSpecLua(layout) {
  var spec = normalizeLayout(layout)
  var weights = []
  for (var i = 0; i < spec.weights.length; i++) weights.push(luaNumber(spec.weights[i]))
  var cells = []
  for (i = 0; i < spec.cells.length; i++) {
    var parts = []
    for (var p = 0; p < spec.cells[i].length; p++) {
      var part = spec.cells[i][p]
      var split = partSplit(part)
      if (split.length > 1) {
        var inner = []
        for (var q = 0; q < split.length; q++) inner.push(luaNumber(split[q]))
        parts.push("{ weight = " + luaNumber(partWeight(part)) +
          ", parts = { " + inner.join(", ") + " } }")
      } else {
        parts.push(luaNumber(partWeight(part)))
      }
    }
    cells.push("{ " + parts.join(", ") + " }")
  }
  return "W.specs[" + luaString(spec.id) + "] = { " +
    "kind = " + luaString(spec.kind) + ", " +
    "orientation = " + luaString(spec.orientation) + ", " +
    "overflow = " + luaString(spec.overflow) + ", " +
    "underfill = " + luaString(spec.underfill) + ", " +
    "grid_columns = " + luaNumber(spec.gridColumns) + ", " +
    "numbers = { " + placeNumbers(spec).join(", ") + " }, " +
    "cells = { " + cells.join(", ") + " }, " +
    "weights = { " + weights.join(", ") + " } }"
}

// Which workspaces the generated file must speak for. Rules are emitted for
// every workspace the profile assigns *and* every workspace that exists right
// now, so switching to a profile that assigns nothing still resets the
// workspaces the previous profile had claimed.
function managedWorkspaceIds(config, liveWorkspaceIds, monitorBlocks) {
  var profile = activeProfile(config)
  var ids = {}
  var key
  for (key in profile.assignments) ids[key] = true
  var live = (liveWorkspaceIds instanceof Array) ? liveWorkspaceIds : []
  var hasNamedWorkspace = false
  for (var i = 0; i < live.length; i++) {
    var normalized = normalizeWorkspaceKey(live[i])
    if (normalized !== null) ids[normalized] = true
    if (normalized && normalized.indexOf("name:") === 0) hasNamedWorkspace = true
  }
  var hasBlocks = false
  if (monitorBlocks && typeof monitorBlocks === "object") {
    for (var mon in monitorBlocks) {
      if (normalizeMonitorName(mon) === null) continue
      var blockIds = blockWorkspaceIds(monitorBlocks[mon])
      if (blockIds.length === 0) continue
      for (var b = 0; b < blockIds.length; b++) ids[blockIds[b]] = true
      hasBlocks = true
    }
  }
  if (!hasNamedWorkspace && !hasBlocks) {
    for (var w = 1; w <= 10; w++) ids[String(w)] = true
  }

  var out = []
  for (key in ids) out.push(key)
  out.sort(function(a, b) {
    var an = normalizeWorkspaceId(a)
    var bn = normalizeWorkspaceId(b)
    if (an !== null && bn !== null) return Number(an) - Number(bn)
    if (an !== null) return -1
    if (bn !== null) return 1
    return a.localeCompare(b)
  })
  return out
}

// The whole runtime: engine, specs, registrations, and this profile's
// workspace rules. Written to disk so it survives a restart, and eval'd
// verbatim so it takes effect now.
function generateLua(config, liveWorkspaceIds, workspaceMonitors, monitorBlocks) {
  var normalized = normalizeConfig(config)
  var profile = activeProfile(normalized)
  var lines = [
    "-- Generated by the Omarchy Workspace Layout plugin. Do not edit.",
    "-- Your layouts and profiles live in ~/.config/omarchy/workspace-layout.json;",
    "-- this file is rewritten from that document every time it changes.",
    "--",
    "-- Active profile: " + profile.name,
    "",
    LUA_RUNTIME,
    ""
  ]

  var i
  for (i = 0; i < normalized.layouts.length; i++) {
    lines.push(layoutSpecLua(normalized.layouts[i]))
  }
  lines.push("")
  for (i = 0; i < normalized.layouts.length; i++) {
    lines.push("W.register(" + luaString(normalized.layouts[i].id) + ")")
  }
  lines.push("")

  var workspaces = managedWorkspaceIds(normalized, liveWorkspaceIds, monitorBlocks)
  var screens = mergeMonitorBlockOwners(workspaceMonitors, monitorBlocks)
  lines.push("W.begin_workspaces()")
  for (i = 0; i < workspaces.length; i++) {
    if (!isWorkspaceManaged(normalized, workspaces[i], screens[workspaces[i]])) continue
    // Resolved per workspace with the monitor it is on right now: a monitor
    // default is a property of where the workspace *is*, so the file is
    // rewritten when workspaces move between screens.
    var id = layoutIdForWorkspace(normalized, workspaces[i], screens[workspaces[i]])
    lines.push("W.set_workspace(" + luaString(workspaces[i]) + ", " +
      luaString(luaLayoutRef(id)) + ")")
    // The layout's own catch rules, expanded onto every workspace running it.
    // Slot targeting and nothing else: a catch says which place an app takes
    // when it opens here, never that it should open here.
    var caught = catchEntries(normalized, id)
    for (var c = 0; c < caught.length; c++) {
      var claimed = slotKeys(caught[c].match)
      var places = []
      for (var q = 0; q < caught[c].slots.length; q++) places.push(luaNumber(caught[c].slots[q]))
      for (var k = 0; k < claimed.length; k++) {
        lines.push("W.set_slot(" + luaString(workspaces[i]) + ", " +
          luaString(claimed[k]) + ", { " + places.join(", ") + " })")
      }
    }
  }
  lines.push("W.finish_workspaces()")
  lines.push("")

  // Emitted unconditionally: with no pins left this is the line that takes the
  // last one's rule back off Hyprland.
  lines.push("W.reset_apps()")
  var pins = pinEntries(normalized)
  var withTabs = {}
  for (i = 0; i < pins.length; i++) {
    if (pins[i].group) withTabs[pins[i].workspace] = true
  }
  for (i = 0; i < pins.length; i++) {
    lines.push("W.set_app(" + luaString(pins[i].match) + ", " +
      luaString(appPattern(pins[i].match)) + ", " + luaString(pins[i].workspace) + ")")
    if (withTabs[pins[i].workspace]) {
      var tabKey = !pins[i].group ? "false"
        : (pins[i].slots.length > 0 ? luaNumber(pins[i].slots[0]) : luaString(pins[i].match))
      var tabs = slotKeys(pins[i].match)
      for (var t = 0; t < tabs.length; t++) {
        lines.push("W.set_group(" + luaString(pins[i].workspace) + ", " + luaString(tabs[t]) + ", " + tabKey + ")")
      }
    }
    if (pins[i].slots.length === 0) continue
    // The layout callback compares classes literally, so a match it cannot
    // reduce to plain class names keeps its workspace and loses its slots.
    var keys = slotKeys(pins[i].match)
    var wanted = []
    for (var s = 0; s < pins[i].slots.length; s++) wanted.push(luaNumber(pins[i].slots[s]))
    for (var j = 0; j < keys.length; j++) {
      lines.push("W.set_slot(" + luaString(pins[i].workspace) + ", " +
        luaString(keys[j]) + ", { " + wanted.join(", ") + " })")
    }
  }
  lines.push("W.start_groups()")
  lines.push("W.relayout()")
  lines.push("")
  return lines.join("\n")
}

// The drag path. Only the edited layout's spec is replaced, then the active
// workspace is asked to re-tile — no re-registration, no rule churn, so
// windows glide instead of blinking.
//
// The first drag on a shipped layout edits a copy, and the workspace runs the
// shipped one until the sync after the drag. `workspaceId` is the workspace that
// shows the copy until then, or null when it does not use the edited layout.
function livePreviewLua(layout, workspaceId) {
  var key = normalizeWorkspaceKey(workspaceId)
  return [
    "local W = _G.__omarchy_wsl",
    "if W then",
    "  " + layoutSpecLua(layout),
    "  W.staged = " + (key === null ? "nil"
      : "{ workspace = " + luaString(key) + ", id = " + luaString(normalizeLayout(layout).id) + " }"),
    "  W.relayout()",
    "end"
  ].join("\n")
}

// The windows in 2 places of a workspace trade places. The Lua side knows which
// window is where.
function swapWindowsLua(workspaceId, from, to) {
  var key = normalizeWorkspaceKey(workspaceId)
  var a = Math.round(Number(from))
  var b = Math.round(Number(to))
  if (key === null || !(a > 0) || !(b > 0) || a === b) return ""
  return "local W = _G.__omarchy_wsl\nif W and W.swap_windows then W.swap_windows(" +
    luaString(key) + ", " + a + ", " + b + ") end"
}

// After a capture: which window is in which place, by address. A window that is
// already there does not move.
function arrangeWindowsLua(workspaceId, addresses) {
  var key = normalizeWorkspaceKey(workspaceId)
  var list = addresses instanceof Array ? addresses : []
  var seats = []
  for (var i = 0; i < list.length; i++) {
    var address = String(list[i] || "").toLowerCase()
    if (!/^0x[0-9a-f]+$/.test(address)) return ""
    seats.push(luaString(address))
  }
  if (key === null || seats.length < 2) return ""
  return "local W = _G.__omarchy_wsl\nif W and W.arrange then W.arrange(" +
    luaString(key) + ", { " + seats.join(", ") + " }) end"
}

// A window rule only fires when a window opens, so pinning an app that is
// already running would otherwise do nothing until you closed and reopened it.
// This is the one-shot catch-up, run when a pin is created and never on a
// plain sync — a window the user deliberately dragged elsewhere afterwards
// should stay where they put it.
//
// `hl.get_windows` filters by an exact class, *not* by a regex the way a window
// rule does, so this asks for the plain classes the match stands for rather
// than the anchored pattern. A match too clever to reduce to class names gets
// no catch-up: its rule still governs every window it opens from now on.
//
// Self-contained rather than a W.* function: it has to work on a session whose
// generated file predates this feature, before the new runtime has been eval'd.
function gatherAppLua(match, workspaceId) {
  var target = normalizeWorkspaceKey(workspaceId)
  var clean = normalizeAppMatch(match)
  if (target === null || clean === null) return ""
  var classes = slotKeys(clean)
  if (classes.length === 0) return ""
  var quoted = []
  for (var i = 0; i < classes.length; i++) quoted.push(luaString(classes[i]))
  return [
    LUA_WORKSPACE_KEY,
    "local target, own = " + luaString(target) + ", {}",
    "local classes = { " + quoted.join(", ") + " }",
    "for _, class in ipairs(classes) do own[class] = true end",
    // Hyprland moves a tab group as a whole, so the app leaves the tabs of other
    // apps first. A group that the user locked keeps the app where it is.
    "local function comes_out(win)",
    "  for _, member in ipairs(win.group and win.group.members or {}) do",
    "    if not own[member.class] then",
    "      if win.group.locked then return false end",
    "      win.group:remove(win)",
    "      return true",
    "    end",
    "  end",
    "  return true",
    "end",
    "for _, class in ipairs(classes) do",
    "  local ok, windows = pcall(function() return hl.get_windows({ class = class }) end)",
    "  if ok and windows then",
    "    for i = 1, #windows do",
    // follow = false is the silent move: the windows come to the workspace,
    // the view stays where the user is.
    "      pcall(function()",
    "        if workspace_key(windows[i].workspace) == target or not comes_out(windows[i]) then return end",
    "        hl.dispatch(hl.dsp.window.move({ workspace = target, window = windows[i], follow = false }))",
    "      end)",
    "    end",
    "  end",
    "end",
    "local W = _G.__omarchy_wsl",
    "if W and W.restore_groups then W.restore_groups() end"
  ].join("\n")
}

// The windows of an app leave the tab group that the user made. The runtime does
// this itself for an app that loses its tabs in the document.
function ungroupAppLua(match, workspaceId) {
  var target = workspaceKey(workspaceId)
  var classes = slotKeys(match)
  if (target === null || classes.length === 0) return ""
  return "local W = _G.__omarchy_wsl\nif W and W.leave_tabs then W.leave_tabs(" + luaString(target) + ", { " +
    classes.map(function(name) { return "[" + luaString(name) + "] = true" }).join(", ") + " }) end"
}

// ------------------------------------------------- swapping workspace numbers
//
// Two workspaces trade numbers. Hyprland's `change_id` renumbers the workspace
// object, so its windows and tiling tree come along; this side moves what the
// active profile keeps by number — the layout each was given, the apps pinned
// there and the `at login` mark. Layouts, monitor defaults and catches are not
// keyed by workspace, and other profiles are not in play, so none of those
// change. Null when nothing in the document would move, which is how every
// other "maybe edit" in this file answers.
function swappedWorkspaces(config, a, b, profileName) {
  var from = normalizeWorkspaceId(a)
  var to = normalizeWorkspaceId(b)
  if (from === null || to === null || from === to) return null
  var draft = normalizeConfig(config)
  var profile = profileName === undefined ? activeProfile(draft) : findProfile(draft, profileName)
  if (!profile) return null
  var changed = false
  if (profile.assignments[from] !== profile.assignments[to]) {
    profile.assignments = exchangedKeys(profile.assignments, from, to)
    changed = true
  }
  for (var match in profile.pins) {
    var pin = profile.pins[match]
    if (pin.workspace !== from && pin.workspace !== to) continue
    pin.workspace = otherEnd(pin.workspace, from, to)
    changed = true
  }
  var fromAtLogin = profile.autostart.indexOf(from) !== -1
  var toAtLogin = profile.autostart.indexOf(to) !== -1
  if (fromAtLogin !== toAtLogin) {
    profile.autostart = normalizeAutostart(profile.autostart.map(function(id) {
      return otherEnd(id, from, to)
    }))
    changed = true
  }
  return changed ? draft : null
}

// The other end of a swap: a key that is one of the two becomes the other.
function otherEnd(key, a, b) {
  return key === a ? b : (key === b ? a : key)
}

// Two keys of a map trade places. An absent key stays absent, so a workspace
// with no entry does not gain one.
function exchangedKeys(map, a, b) {
  var out = {}
  for (var key in map) out[otherEnd(key, a, b)] = map[key]
  return out
}

// The live half of a swap, for `hyprctl eval`. Self-contained like
// gatherAppLua: it must run on a session whose generated file predates it.
//
// Workspace rules are keyed by number and re-apply the moment a workspace
// arrives at a new one, so a workspace that simply moved would be re-tiled
// into whatever layout its new number had, and a tree that passes through a
// foreign layout comes back rearranged. Each destination — the spare number
// included — is therefore given the arriving workspace's own layout *before*
// the move. The sync that follows the document swap reissues the same rules,
// which updates them in place and re-tiles nothing.
//
// A `change_id` onto a number that is taken only warns, so the outcome is
// checked at the end rather than trusted. Nothing here disables a rule: a
// rule is one object per number, and disabling it is not undone by reissuing.
// Neither workspace live is not an error — the document half still applies.
//
// With one workspace live, the other is made to exist first, with a
// `persistent` rule that is lifted again once it has moved, and the swap is
// then the same two-workspace exchange. A plain renumbering is announced in
// no way Quickshell understands, so the shell would keep showing the old
// number; a workspace being created and an empty one being destroyed are
// ordinary events, and it follows both.
function swapWorkspacesLua(a, b) {
  var from = normalizeWorkspaceId(a)
  var to = normalizeWorkspaceId(b)
  if (from === null || to === null || from === to) return ""
  var pair = "workspaces " + from + " and " + to
  return [
    'if type(hl.dsp.workspace.change_id) ~= "function" then',
    '  error("swapping ' + pair + ' needs Hyprland 0.56 or newer", 0)',
    "end",
    "local first, second = hl.get_workspace(" + from + "), hl.get_workspace(" + to + ")",
    "local function park(id, layout)",
    "  hl.workspace_rule({ workspace = tostring(id), layout = layout })",
    "end",
    "local function move(ws, id)",
    "  hl.dispatch(hl.dsp.workspace.change_id({ workspace = ws, id = id }))",
    "end",
    "local function summon(id, layout)",
    "  hl.workspace_rule({ workspace = tostring(id), layout = layout, persistent = true })",
    // A rule takes effect on the compositor's next scheduled pass, which is
    // after this evaluation returns; asking for it now is what makes the
    // workspace exist in time to be swapped.
    "  hl.exec_scheduled_prop_refresh_immediately()",
    "  local ws = hl.get_workspace(id)",
    "  if not ws then",
    "    hl.workspace_rule({ workspace = tostring(id), layout = layout, persistent = false })",
    '    error("workspace " .. id .. " could not be created", 0)',
    "  end",
    "  return ws",
    "end",
    "local made = nil",
    "if first and not second then",
    "  second = summon(" + to + ", first.tiled_layout)",
    "  made = " + to,
    "elseif second and not first then",
    "  first = summon(" + from + ", second.tiled_layout)",
    "  made = " + from,
    "end",
    "if first and second then",
    "  local used = {}",
    // A named workspace has no id since Hyprland 0.57, and nil is no table key.
    "  for _, ws in pairs(hl.get_workspaces()) do if ws.id then used[ws.id] = true end end",
    "  local spare = 2147483647",
    "  while used[spare] do spare = spare - 1 end",
    "  local first_layout, second_layout = first.tiled_layout, second.tiled_layout",
    "  park(spare, first_layout)",
    "  move(first, spare)",
    "  park(" + from + ", second_layout)",
    "  move(second, " + from + ")",
    "  park(" + to + ", first_layout)",
    "  move(first, " + to + ")",
    "end",
    // Persistence was set on the summoned number, where the live workspace
    // now sits; the empty one has the vacated number and nothing keeping it.
    "if made then",
    "  local ws = hl.get_workspace(made)",
    "  hl.workspace_rule({ workspace = tostring(made), layout = ws and ws.tiled_layout or nil, persistent = false })",
    "end",
    "if (first and hl.get_workspace(" + to + ") ~= first)",
    "    or (second and hl.get_workspace(" + from + ") ~= second) then",
    '  error("' + pair + ' did not swap", 0)',
    "end",
    // What the runtime knows by number trades places too. A reset can come
    // before the next sync, and it has to find the claim.
    "local W = _G.__omarchy_wsl or {}",
    'for _, name in ipairs({ "owned", "slots", "windows", "groups", "collected" }) do',
    "  local list = W[name]",
    '  if list then list["' + from + '"], list["' + to + '"] = list["' + to + '"], list["' + from + '"] end',
    "end"
  ].join("\n")
}

// --------------------------------------------------------------- reporting

// One line about a workspace, for `workspace-layout status`. Written for a
// terminal: what it is tiling with, which profile decided that, and what is
// pinned there.
function statusLine(config, workspaceId, monitorName, shownNames) {
  var key = normalizeWorkspaceKey(workspaceId)
  if (key === null) return "workspace " + workspaceId + " is out of range"
  var profile = activeProfile(config)
  var id = layoutIdForWorkspace(config, key, monitorName)
  var layout = findLayout(config, id)
  var monitor = normalizeMonitorName(monitorName)
  var managed = isWorkspaceManaged(config, key, monitorName)

  var source = { workspace: "workspace", monitor: "monitor " + monitor, all: "profile default" }[
    layoutSource(config, key, monitorName)]

  var parts = ["workspace " + ((shownNames && shownNames[key]) || workspaceLabel(key))]
  parts.push(managed ? (layout ? layout.name + " (" + describeLayout(layout) + ")" : "Hyprland " + id) : "Omarchy layout")
  parts.push("from " + (managed ? source : "Omarchy"))
  parts.push("profile " + profile.name)

  var pins = pinsForWorkspace(config, key)
  if (pins.length > 0) {
    var apps = []
    for (var i = 0; i < pins.length; i++) {
      var label = pins[i].name || pins[i].match
      apps.push(pins[i].slots.length > 0 ? label + "@" + pins[i].slots.join(",") : label)
    }
    parts.push("apps " + apps.join(" "))
  }
  // Said separately from the pins because it is a different claim: these apps
  // are not sent here, the shape simply keeps them a place when they arrive.
  var caught = catchesForWorkspace(config, key, monitorName)
  if (caught.length > 0) {
    var kept = []
    for (var c = 0; c < caught.length; c++) {
      kept.push((caught[c].name || caught[c].match) + "@" + caught[c].slots.join(","))
    }
    parts.push("caught " + kept.join(" "))
  }
  if (isAutostart(config, key)) parts.push("opens at login")
  return parts.join(" · ")
}

// The whole picture as data, for `workspace-layout json`. Everything a script
// could want to read without parsing the config file itself — including how
// each workspace currently resolves, which the file does not say.
//
// `catalog` adds what opens each pinned app here and now: `command`, `app`,
// `review` or `none`.
function stateJson(config, workspaceMonitors, liveWorkspaceIds, monitorBlocks, catalog) {
  var normalized = normalizeConfig(config)
  var profile = activeProfile(normalized)
  var screens = mergeMonitorBlockOwners(workspaceMonitors, monitorBlocks)
  var ids = managedWorkspaceIds(normalized, liveWorkspaceIds, monitorBlocks)
  var i

  var workspaces = []
  for (i = 0; i < ids.length; i++) {
    var managed = isWorkspaceManaged(normalized, ids[i], screens[ids[i]])
    var id = managed ? layoutIdForWorkspace(normalized, ids[i], screens[ids[i]]) : null
    var layout = findLayout(normalized, id)
    workspaces.push({
      workspace: normalizeWorkspaceId(ids[i]) === null ? ids[i] : Number(ids[i]),
      monitor: screens[ids[i]] || "",
      layout: id,
      name: layout ? layout.name : (id || "Omarchy"),
      managed: managed,
      builtin: !managed || isBuiltin(id),
      places: layout ? totalCells(layout.cells) : 0,
      autostart: isAutostart(normalized, ids[i])
    })
  }

  var layouts = []
  for (i = 0; i < normalized.layouts.length; i++) {
    var each = normalized.layouts[i]
    layouts.push({
      id: each.id,
      name: each.name,
      kind: each.kind,
      orientation: each.orientation,
      weights: each.weights,
      cells: each.cells,
      numbers: each.kind === "ratio" ? placeNumbers(each) : [],
      places: totalCells(each.cells),
      catches: catchEntries(normalized, each.id)
    })
  }

  var names = []
  for (i = 0; i < normalized.profiles.length; i++) names.push(normalized.profiles[i].name)

  var pins = pinEntries(normalized)
  if (catalog) {
    var index = catalogIndex(catalog)
    for (i = 0; i < pins.length; i++) pins[i].launcher = pinLauncher(pins[i], index).kind
  }

  return {
    profile: profile.name,
    profiles: names,
    fallback: profile.fallback,
    monitors: profile.monitors,
    workspaces: workspaces,
    layouts: layouts,
    pins: pins
  }
}

// `1,3` or `1 3` — how a slot list arrives from a shell.
function parseSlots(text) {
  var out = []
  var parts = String(text === undefined || text === null ? "" : text).split(/[^0-9]+/)
  for (var i = 0; i < parts.length; i++) {
    if (parts[i] === "") continue
    var slot = Math.round(Number(parts[i]))
    if (!isFiniteNumber(slot) || slot < 1 || slot > MAX_SLOTS || out.indexOf(slot) !== -1) continue
    out.push(slot)
  }
  out.sort(function(a, b) { return a - b })
  return out
}

// ----------------------------------------------------------------- commands

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

function utf8Bytes(text) {
  return unescape(encodeURIComponent(String(text)))
}

// The text of the document as it goes to the disk.
function documentText(config) {
  return JSON.stringify(config, null, 2) + "\n"
}

// The plugin has to be able to read what it writes.
function fitsOnDisk(text) {
  return utf8Bytes(text).length <= MAX_FILE_BYTES
}

// Compare the exact UTF-8 document read by each panel before it changes the compositor.
function contentToken(text) {
  var bytes = utf8Bytes(text)
  var hash = 2166136261
  for (var i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes.charCodeAt(i), 16777619)
  var hex = (hash >>> 0).toString(16)
  return ("00000000" + hex).slice(-8)
}

var CONFIG_CHANGED = "The layout config changed. Retry the operation."

function guardConfigLua(lua, path, token) {
  if (!token) return lua
  return [
    "local source, message, code = io.open(" + luaString(path) + ", 'rb')",
    "if not source and code ~= 2 then error(message or 'Cannot read the layout config', 0) end",
    "local expected = " + luaString(token),
    "local actual = 'missing'",
    "if source then",
    "  local text = source:read(" + (MAX_FILE_BYTES + 1) + ") or ''; source:close()",
    "  local hash = 2166136261",
    "  for i = 1, #text do hash = ((hash ~ text:byte(i)) * 16777619) & 0xffffffff end",
    "  actual = string.format('%08x', hash)",
    "end",
    "if actual ~= expected then error(" + luaString(CONFIG_CHANGED) + ", 0) end",
    lua
  ].join("\n")
}

// hyprctl parses an argument that starts with "-" as a flag, and Lua comments
// start with "--" — a payload that opens with a comment banner is read as
// garbage flags and never runs. A do-block guarantees the first character is a
// letter whatever the payload contains. Everything the runtime defines hangs
// off the _G table, so the extra scope changes nothing.
function evalPayload(lua) {
  return "do\n" + String(lua) + "\nend"
}

// The command that prints a file, and stops one byte after MAX_FILE_BYTES. That
// byte shows that the file is too large. The command opens the file one time, so
// a file that grows or changes in the meantime cannot pass the limit. Exit 2
// means that nothing is at the path. A link without its target is something: the
// folder with the dotfiles can be missing for a moment.
function limitedReadArgs(path) {
  return ["sh", "-c",
    '[ -e "$1" ] || [ -L "$1" ] || exit 2; [ -f "$1" ] || exit 3; exec head -c "$2" -- "$1"',
    "workspace-layout-read", String(path), String(MAX_FILE_BYTES + 1)]
}

// The command that reads `hyprctl -j` for each name, with a record separator
// between the replies. Each window picks its own title, so the size of a reply
// needs a limit. A reply that is cut off makes hyprctl fail, and so does the
// command.
function hyprctlReadArgs(names) {
  var reads = names.map(function(name) { return "hyprctl -j " + name })
  return ["bash", "-o", "pipefail", "-c",
    "{ " + reads.join(" && printf '\\036' && ") + "; } | head -c " + MAX_REPLY_BYTES]
}

function hyprctlEvalArgs(lua) {
  return ["hyprctl", "eval", evalPayload(lua)]
}

// Hyprland has no "focus this workspace" IPC that Quickshell exposes directly,
// so the bar's `run` shell is the shortest honest path. When per-monitor
// workspace blocks are active and the target is in the monitor's own block,
// delegate to `o.workspaces.focus(slot, monitor)` so the monitor is focused
// and reclaimed the same way Omarchy's own workspace bar does.
function focusWorkspaceCommand(workspaceId, options) {
  var key = normalizeWorkspaceKey(workspaceId)
  if (key === null) return ""
  var opts = options || {}
  var optBlock = normalizeMonitorBlock(opts.block)
  if (opts.perMonitor && opts.monitorName && key.indexOf("name:") !== 0
    && optBlock !== null && workspaceBlockOf(key) === optBlock) {
    var slot = workspaceSlotOf(key)
    var monitor = normalizeMonitorName(opts.monitorName)
    if (monitor !== null) {
      return "hyprctl dispatch " +
        shellQuote("o.workspaces.focus(" + slot + ", " + luaString(monitor) + ")")
    }
  }
  return "hyprctl dispatch " +
    shellQuote("hl.dsp.focus({ workspace = " + luaString(key) + " })")
}

// ------------------------------------------------------------------ loader

var LOADER_MARKER = "omarchy-workspace-layout.lua"

// One line, guarded by an existence check, so removing the plugin's generated
// file cannot break the user's Hyprland config.
function loaderLine() {
  return '-- Added by the Omarchy Workspace Layout plugin: registers its Lua tiling layouts.\n' +
    'do local path = (os.getenv("XDG_CONFIG_HOME") or os.getenv("HOME") .. "/.config") .. ' +
    '"/hypr/omarchy-workspace-layout.lua"; local file = io.open(path, "r"); ' +
    'if file then file:close(); dofile(path) end end'
}

function needsLoader(hyprlandLua) {
  return String(hyprlandLua || "").indexOf(LOADER_MARKER) === -1
}

function withLoader(hyprlandLua) {
  var text = String(hyprlandLua || "")
  if (!needsLoader(text)) return text
  var separator = text.length === 0 || /\n\s*$/.test(text) ? "\n" : "\n\n"
  return text + separator + loaderLine() + "\n"
}

// ------------------------------------------------------------------ exports

if (typeof module !== "undefined") {
  module.exports = {
    MIN_WEIGHT: MIN_WEIGHT,
    MAX_SLOTS: MAX_SLOTS,
    MAX_FILE_BYTES: MAX_FILE_BYTES,
    MAX_REPLY_BYTES: MAX_REPLY_BYTES,
    MAX_TOGGLE_BYTES: MAX_TOGGLE_BYTES,
    MAX_TOGGLE_FILES: MAX_TOGGLE_FILES,
    SNAP_POINTS: SNAP_POINTS,
    LUA_RUNTIME: LUA_RUNTIME,
    BUILTIN_LAYOUTS: BUILTIN_LAYOUTS,
    UNMANAGED: UNMANAGED,
    isReservedLayout: isReservedLayout,
    releaseWorkspace: releaseWorkspace,
    releasedWorkspaces: releasedWorkspaces,
    letGoLua: letGoLua,
    claimLayout: claimLayout,
    layoutLibrary: layoutLibrary,
    layoutSource: layoutSource,
    inheritsLayout: inheritsLayout,
    overruledChoices: overruledChoices,
    stripBoxes: stripBoxes,
    movedCursor: movedCursor,
    shapeEven: shapeEven,
    placeNumbers: placeNumbers,
    resizedShape: resizedShape,
    splitPlace: splitPlace,
    mergePlaces: mergePlaces,
    removePlace: removePlace,
    movePlace: movePlace,
    steppedShape: steppedShape,
    swappedNumbers: swappedNumbers,
    placeActions: placeActions,
    applyShape: applyShape,
    changesShape: changesShape,
    staleOmarchyToggles: staleOmarchyToggles,
    followLiveLayouts: followLiveLayouts,
    omarchyToggleScanArgs: omarchyToggleScanArgs,
    CONFIG_CHANGED: CONFIG_CHANGED,
    normalizeWeights: normalizeWeights,
    fillOrder: fillOrder,
    defaultUnderfill: defaultUnderfill,
    evenWeights: evenWeights,
    dividerPositions: dividerPositions,
    dividerScale: dividerScale,
    setDivider: setDivider,
    normalizeCells: normalizeCells,
    totalCells: totalCells,
    cellParts: cellParts,
    partWeight: partWeight,
    partSplit: partSplit,
    partPieces: partPieces,
    shapeSetCell: shapeSetCell,
    shapeSetPiece: shapeSetPiece,
    growForCount: growForCount,
    rectSlotPositions: rectSlotPositions,
    placeAddresses: placeAddresses,
    slotRects: slotRects,
    sanitizeName: sanitizeName,
    slugify: slugify,
    uniqueLayoutId: uniqueLayoutId,
    customLayoutId: customLayoutId,
    uniqueLayoutName: uniqueLayoutName,
    normalizeLayout: normalizeLayout,
    describeLayout: describeLayout,
    formatWeight: formatWeight,
    presets: presets,
    isPreset: isPreset,
    isBuiltin: isBuiltin,
    defaultConfig: defaultConfig,
    normalizeConfig: normalizeConfig,
    normalizeProfile: normalizeProfile,
    normalizeWorkspaceId: normalizeWorkspaceId,
    MAX_WORKSPACE_ID: MAX_WORKSPACE_ID,
    MONITOR_SLOTS: MONITOR_SLOTS,
    MAX_MONITOR_BLOCK: MAX_MONITOR_BLOCK,
    normalizeMonitorBlock: normalizeMonitorBlock,
    parseMonitorBlocks: parseMonitorBlocks,
    workspaceBlockOf: workspaceBlockOf,
    workspaceSlotOf: workspaceSlotOf,
    blockWorkspaceIds: blockWorkspaceIds,
    mergeMonitorBlockOwners: mergeMonitorBlockOwners,
    workspaceDisplayLabel: workspaceDisplayLabel,
    normalizeMonitorName: normalizeMonitorName,
    normalizeWorkspaceKey: normalizeWorkspaceKey,
    workspaceKey: normalizeWorkspaceKey,
    workspaceSnapshot: workspaceSnapshot,
    workspaceShownNames: workspaceShownNames,
    workspaceRenames: workspaceRenames,
    uniqueWorkspaceNames: uniqueWorkspaceNames,
    renamedWorkspaces: renamedWorkspaces,
    namedWorkspaceKey: namedWorkspaceKey,
    workspaceLabel: workspaceLabel,
    findLayout: findLayout,
    findProfile: findProfile,
    activeProfile: activeProfile,
    layoutIdForWorkspace: layoutIdForWorkspace,
    isWorkspaceManaged: isWorkspaceManaged,
    parseOmarchyToggleLua: parseOmarchyToggleLua,
    parseOmarchyToggleFiles: parseOmarchyToggleFiles,
    parseOmarchyToggleSnapshot: parseOmarchyToggleSnapshot,
    followOmarchyToggles: followOmarchyToggles,
    normalizeAppMatch: normalizeAppMatch,
    normalizePin: normalizePin,
    normalizeEntryId: normalizeEntryId,
    learnedPin: learnedPin,
    carryLauncher: carryLauncher,
    pinsToReview: pinsToReview,
    placeLines: placeLines,
    rebuiltPins: rebuiltPins,
    normalizeGroup: normalizeGroup,
    MAX_GROUP_WINDOWS: MAX_GROUP_WINDOWS,
    MAX_COMMAND_LENGTH: MAX_COMMAND_LENGTH,
    pinEditorError: pinEditorError,
    editedPin: editedPin,
    slotKeys: slotKeys,
    slotApps: slotApps,
    placeTabs: placeTabs,
    setPlaceTabs: setPlaceTabs,
    aimedPin: aimedPin,
    swappedPins: swappedPins,
    dropDirections: dropDirections,
    captureLayout: captureLayout,
    tiledTargets: tiledTargets,
    clientSnapshot: clientSnapshot,
    overviewWorkspaces: overviewWorkspaces,
    freeWorkspace: freeWorkspace,
    overviewGrid: overviewGrid,
    monitorAspect: monitorAspect,
    workspaceApps: workspaceApps,
    compareWorkspaceKeys: compareWorkspaceKeys,
    captureClients: captureClients,
    appPattern: appPattern,
    pinEntries: pinEntries,
    normalizeCatch: normalizeCatch,
    normalizeCatches: normalizeCatches,
    catchEntries: catchEntries,
    catchesForWorkspace: catchesForWorkspace,
    catchedApps: catchedApps,
    swappedCatches: swappedCatches,
    pinsForWorkspace: pinsForWorkspace,
    inPlaceOrder: inPlaceOrder,
    pinnedWorkspace: pinnedWorkspace,
    searchApps: searchApps,
    normalizeCatalogEntry: normalizeCatalogEntry,
    catalogIndex: catalogIndex,
    argumentList: argumentList,
    launchAppLua: launchAppLua,
    shellCommandFromArgs: shellCommandFromArgs,
    terminalLaunch: terminalLaunch,
    terminalClassFor: terminalClassFor,
    missingApps: missingApps,
    missingCount: missingCount,
    normalizeAutostart: normalizeAutostart,
    autostartWorkspaces: autostartWorkspaces,
    isAutostart: isAutostart,
    toggledAutostart: toggledAutostart,
    withoutAutostart: withoutAutostart,
    autostartPlan: autostartPlan,
    launchToken: launchToken,
    matchLaunchedWindows: matchLaunchedWindows,
    gatherAppLua: gatherAppLua,
    swapWindowsLua: swapWindowsLua,
    arrangeWindowsLua: arrangeWindowsLua,
    ungroupAppLua: ungroupAppLua,
    swappedWorkspaces: swappedWorkspaces,
    swapWorkspacesLua: swapWorkspacesLua,
    uniqueProfileName: uniqueProfileName,
    luaLayoutName: luaLayoutName,
    luaLayoutRef: luaLayoutRef,
    layoutSpecLua: layoutSpecLua,
    managedWorkspaceIds: managedWorkspaceIds,
    generateLua: generateLua,
    livePreviewLua: livePreviewLua,
    shellQuote: shellQuote,
    documentText: documentText,
    fitsOnDisk: fitsOnDisk,
    contentToken: contentToken,
    guardConfigLua: guardConfigLua,
    evalPayload: evalPayload,
    limitedReadArgs: limitedReadArgs,
    hyprctlReadArgs: hyprctlReadArgs,
    hyprctlEvalArgs: hyprctlEvalArgs,
    focusWorkspaceCommand: focusWorkspaceCommand,
    statusLine: statusLine,
    stateJson: stateJson,
    parseSlots: parseSlots,
    loaderLine: loaderLine,
    needsLoader: needsLoader,
    withLoader: withLoader
  }
}
