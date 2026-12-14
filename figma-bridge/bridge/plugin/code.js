// Figma Local Bridge — plugin main thread
//
// Reads the scene graph that Figma Desktop already holds in memory, through the plugin API,
// **without going through Figma's servers**:
//   - structure: figma.root / getNodeByIdAsync / findAll  -> no HTTP, no quota
//   - images:    node.exportAsync                          -> rasterised locally by Figma's own renderer
// Unlike REST `/v1/images` (429s with retry-after of ~4.5 days) or MCP (metered per seat),
// the only limit here is local machine performance.
//
// The output is a flat node list with the same fields as a REST-API dump
// (id/name/type/x/y/w/h/depth/font/fills/effects/layout/exportSettings/renderBounds),
// so tools built for REST dumps can consume it unchanged.

figma.showUI(__html__, { width: 230, height: 44, title: 'Figma Local Bridge' });

// A hidden panel keeps running: its WebSocket stays connected, so the bridge keeps working.
function hidePanel() {
  figma.ui.hide();
  figma.notify('Figma Local Bridge is still running in the background. Run the plugin again to show its panel.', { timeout: 5000 });
}

figma.ui.onmessage = async (msg) => {
  if (msg && msg.type === 'hide') { hidePanel(); return; }
  if (!msg || msg.type !== 'cmd') return;
  try {
    const result = await handle(msg.cmd, msg.params || {});
    figma.ui.postMessage({ id: msg.id, result });
  } catch (e) {
    // Figma's stack strings do not include the message, so send the message first
    figma.ui.postMessage({ id: msg.id, error: String((e && e.message) || (e && e.stack) || e) });
  }
};

// ============================================================
// Helpers
// ============================================================

const r2 = (n) => (typeof n === 'number' && isFinite(n) ? Math.round(n * 100) / 100 : undefined);

/** The plugin API returns figma.mixed (a Symbol) when a property varies within a node; filter it out */
const isMixed = (v) => v === figma.mixed;

function toHex(c) {
  if (!c) return null;
  const h = (v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  return ('#' + h(c.r) + h(c.g) + h(c.b)).toUpperCase();
}

/**
 * Converts line height to pixels, matching REST's `style.lineHeightPx`.
 *
 * The plugin API returns `{unit, value}` with three possible units; REST returns a ready
 * pixel value. Handle every unit explicitly: an undefined value is silently dropped by
 * `JSON.stringify`, which can make downstream checks pass without actually checking anything.
 *
 * AUTO depends on the font's ascender/descender metrics, which the plugin cannot compute.
 * It is left empty and only `lineHeightUnit` is reported, so consumers can fill it in from
 * font metrics. Do not fall back to the node's box height: a fixed-height text box can be
 * 32px tall while its real line height is 43.33px.
 */
function lineHeightPx(lh, sizePx) {
  if (isMixed(lh) || !lh) return undefined;
  if (lh.unit === 'PIXELS') return r2(lh.value);
  if (lh.unit === 'PERCENT' && typeof sizePx === 'number') return r2((sizePx * lh.value) / 100);
  return undefined;
}

/** The plugin API only gives fontName.style ("Regular"/"Semibold"…); REST gives a numeric fontWeight. Map one to the other */
const WEIGHT_BY_STYLE = {
  thin: 100, extralight: 200, ultralight: 200, light: 300, regular: 400, normal: 400,
  medium: 500, semibold: 600, demibold: 600, bold: 700, extrabold: 800, ultrabold: 800, black: 900, heavy: 900,
};
function styleToWeight(styleName) {
  if (!styleName) return undefined;
  const key = String(styleName).toLowerCase().replace(/[\s_-]/g, '').replace(/italic|oblique/g, '');
  return WEIGHT_BY_STYLE[key];
}

async function getNode(id) {
  if (typeof figma.getNodeByIdAsync === 'function') return await figma.getNodeByIdAsync(id);
  return figma.getNodeById(id);
}

/**
 * figma.fileKey is gated by the manifest's "permissions": ["fileKey"]. Without it, reading
 * the property **throws** (it does not return undefined). We don't need it, so read it
 * defensively and never let it crash the plugin.
 */
function readFileKey() {
  try {
    return figma.fileKey || undefined;
  } catch (_) {
    return undefined;
  }
}

function summarizeFills(fills) {
  if (isMixed(fills) || !Array.isArray(fills) || !fills.length) return undefined;
  const out = [];
  for (const f of fills) {
    if (f.visible === false) continue;
    if (f.type === 'SOLID') {
      out.push({ type: 'SOLID', color: toHex(f.color), opacity: r2(f.opacity !== undefined ? f.opacity : 1) });
    } else if (f.type === 'IMAGE') {
      // REST calls it imageRef, the plugin API calls it imageHash; normalise to imageRef
      out.push({ type: 'IMAGE', scaleMode: f.scaleMode, imageRef: f.imageHash });
    } else if (String(f.type).indexOf('GRADIENT') === 0) {
      out.push({
        type: f.type,
        stops: (f.gradientStops || []).map((s) => ({ pos: r2(s.position), color: toHex(s.color) })),
      });
    } else {
      out.push({ type: f.type });
    }
  }
  return out.length ? out : undefined;
}

// ============================================================
// Serialisation (REST-dump compatible record format)
// ============================================================

function extract(node, parentBox) {
  const box = ('absoluteBoundingBox' in node ? node.absoluteBoundingBox : null) || null;
  const rec = { id: node.id, name: node.name, type: node.type };

  // Position = difference of absoluteBoundingBox values (same as a REST dump).
  // node.x/node.y are in the parent's coordinate space and disagree with REST under rotation/transforms.
  if (box) {
    rec.x = r2(parentBox ? box.x - parentBox.x : 0);
    rec.y = r2(parentBox ? box.y - parentBox.y : 0);
    rec.w = r2(box.width);
    rec.h = r2(box.height);
    // Canvas (page) position, so a layer can be placed next to another anywhere on the page.
    // x/y stay relative to the parent for REST compatibility; for a dump root they are 0.
    rec.absX = r2(box.x);
    rec.absY = r2(box.y);
  }

  // Render bounds: the area actually painted, including effects such as shadows.
  // One of the most useful fields here: it gives the exact ink bounds of text, so there is
  // no need to estimate them from the text box.
  const rb = 'absoluteRenderBounds' in node ? node.absoluteRenderBounds : null;
  if (rb && box && (r2(rb.width) !== r2(box.width) || r2(rb.height) !== r2(box.height))) {
    rec.renderBounds = { dx: r2(rb.x - box.x), dy: r2(rb.y - box.y), w: r2(rb.width), h: r2(rb.height) };
  }
  // Text that is invisible at rest (opacity 0 or hidden on itself or a parent, e.g. an animated face) has no
  // render bounds. Measure its ink on a temporary visible clone on the page, then delete the clone.
  if (!rb && box && node.type === 'TEXT') {
    try {
      const c = node.clone();
      figma.currentPage.appendChild(c);
      c.visible = true; c.opacity = 1; c.x = box.x; c.y = box.y;
      const cb = c.absoluteBoundingBox, cr = c.absoluteRenderBounds;
      if (cb && cr) {
        rec.renderBounds = { dx: r2(cr.x - cb.x), dy: r2(cr.y - cb.y), w: r2(cr.width), h: r2(cr.height) };
        rec.inkFromClone = true;
      }
      c.remove();
    } catch (e) { /* leave unmeasured */ }
  }

  // Rotation and flips: absX/absY/w/h are the axis-aligned box, which is not enough to rebuild a
  // rotated or mirrored layer. Only reported when the layer is not plain upright.
  if ('rotation' in node && typeof node.rotation === 'number' && Math.abs(node.rotation) > 0.01) rec.rotation = r2(node.rotation);
  if ('absoluteTransform' in node && node.absoluteTransform) {
    const t = node.absoluteTransform;
    const det = t[0][0] * t[1][1] - t[0][1] * t[1][0];
    if (det < 0) rec.flipped = true;
    if (rec.rotation !== undefined || det < 0) {
      const r4 = (v) => Math.round(v * 10000) / 10000;
      rec.transform = [[r4(t[0][0]), r4(t[0][1]), r2(t[0][2])], [r4(t[1][0]), r4(t[1][1]), r2(t[1][2])]];
    }
  }

  if ('clipsContent' in node && node.clipsContent === true) rec.clips = true;
  if ('visible' in node && node.visible === false) rec.hidden = true;
  if ('opacity' in node && node.opacity !== undefined && node.opacity !== 1) rec.opacity = r2(node.opacity);

  if ('blendMode' in node && node.blendMode && node.blendMode !== 'PASS_THROUGH' && node.blendMode !== 'NORMAL') {
    rec.blendMode = node.blendMode;
  }

  if ('effects' in node && Array.isArray(node.effects) && node.effects.length) {
    const eff = node.effects
      .filter((e) => e.visible !== false)
      .map((e) => ({
        type: e.type,
        radius: r2(e.radius),
        color: e.color ? toHex(e.color) : undefined,
        opacity: e.color ? r2(e.color.a) : undefined,
        offset: e.offset ? { x: r2(e.offset.x), y: r2(e.offset.y) } : undefined,
        spread: typeof e.spread === 'number' ? r2(e.spread) : undefined,
      }));
    if (eff.length) rec.effects = eff;
  }

  if ('cornerRadius' in node && !isMixed(node.cornerRadius) && typeof node.cornerRadius === 'number') {
    rec.cornerRadius = r2(node.cornerRadius);
  }
  if ('topLeftRadius' in node) {
    const radii = [node.topLeftRadius, node.topRightRadius, node.bottomRightRadius, node.bottomLeftRadius];
    if (radii.some((v) => typeof v === 'number' && v > 0)) rec.cornerRadii = radii.map(r2);
  }

  if (node.type === 'TEXT') {
    rec.text = node.characters;
    const fs = node.fontSize;
    const fn = node.fontName;
    const lh = node.lineHeight;
    const sizePx = isMixed(fs) ? node.getRangeFontSize(0, 1) : fs;
    const styleName = isMixed(fn) ? node.getRangeFontName(0, 1).style : fn && fn.style;
    rec.font = {
      size: r2(sizePx),
      weight: styleToWeight(styleName),
      // Some font families name weights like "65W"/"75W", which the map above can't parse,
      // so weight comes out empty. Report the raw style too, so consumers can pick the exact font file.
      style: styleName || undefined,
      family: isMixed(fn) ? node.getRangeFontName(0, 1).family : fn && fn.family,
      lineHeightPx: lineHeightPx(lh, sizePx),
      lineHeightUnit: isMixed(lh) ? 'MIXED' : lh && lh.unit,
      align: node.textAlignHorizontal,
      valign: node.textAlignVertical,
    };
    // Flag mixed size/font within one text node, so the first character's values aren't taken as the whole node's
    if (isMixed(fs) || isMixed(fn)) rec.font.mixed = true;
  }

  const fills = summarizeFills('fills' in node ? node.fills : undefined);
  if (fills) rec.fills = fills;
  const strokes = summarizeFills('strokes' in node ? node.strokes : undefined);
  if (strokes) {
    rec.strokes = strokes;
    if ('strokeWeight' in node && !isMixed(node.strokeWeight)) rec.strokeWeight = r2(node.strokeWeight);
    else if ('strokeTopWeight' in node) {
      rec.strokeWeights = [node.strokeTopWeight, node.strokeRightWeight, node.strokeBottomWeight, node.strokeLeftWeight].map(r2);
    }
    if ('strokeAlign' in node) rec.strokeAlign = node.strokeAlign;
  }

  if ('layoutMode' in node && node.layoutMode && node.layoutMode !== 'NONE') {
    rec.layout = {
      mode: node.layoutMode,
      itemSpacing: r2(node.itemSpacing),
      padding: [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft].map(r2),
      primaryAlign: node.primaryAxisAlignItems,
      counterAlign: node.counterAxisAlignItems,
    };
  }

  if ('exportSettings' in node && Array.isArray(node.exportSettings) && node.exportSettings.length) {
    rec.exportSettings = node.exportSettings.map((e) => ({
      format: e.format,
      scale: e.constraint && e.constraint.type === 'SCALE' ? e.constraint.value : undefined,
      suffix: e.suffix,
    }));
  }

  return rec;
}

/** Depth-first flatten with a depth field; the hierarchy can be rebuilt from order + depth */
function walk(node, parentBox, depth, maxDepth, acc) {
  const rec = extract(node, parentBox);
  rec.depth = depth;
  acc.push(rec);
  if (depth >= maxDepth) return acc;
  const kids = 'children' in node ? node.children : [];
  // A page has no bounding box: its children are measured from the canvas origin, so a dump of a
  // page reports where each top-level frame sits instead of 0,0 for all of them.
  const nextBox = ('absoluteBoundingBox' in node && node.absoluteBoundingBox)
    || (node.type === 'PAGE' ? { x: 0, y: 0 } : parentBox);
  for (const k of kids) walk(k, nextBox, depth + 1, maxDepth, acc);
  return acc;
}

// ============================================================
// Export
// ============================================================

function hiddenChain(node) {
  const chain = [];
  let cur = node;
  while (cur && cur.type !== 'PAGE' && cur.type !== 'DOCUMENT') {
    if ('visible' in cur && cur.visible === false) chain.push(cur);
    cur = cur.parent;
  }
  return chain;
}

/** The node and every ancestor whose opacity is below 1 (opacity 0 anywhere up the chain exports blank). */
function translucentChain(node) {
  const chain = [];
  let cur = node;
  while (cur && cur.type !== 'PAGE' && cur.type !== 'DOCUMENT') {
    if ('opacity' in cur && typeof cur.opacity === 'number' && cur.opacity < 1) chain.push(cur);
    cur = cur.parent;
  }
  return chain;
}

function pageOf(node) {
  let cur = node;
  while (cur && cur.type !== 'PAGE') cur = cur.parent;
  return cur || figma.currentPage;
}

/**
 * If a node (or any ancestor) is hidden, exportAsync renders a blank 1x1 image.
 * So: make the whole hidden ancestor chain visible -> export -> hide it again.
 * Dev Mode is read-only and cannot change visibility, so there we raise an error asking for
 * a file with edit access instead of returning a blank image.
 *
 * opts.opaque: the node and its ancestors are exported at full opacity (motion layers often rest at
 *   opacity 0, which exports blank). Opacities are restored afterwards, variable bindings included.
 * opts.unclipped: a copy of the node is moved to the page at the same absolute transform and exported
 *   there, so no ancestor frame's "clip content" crops it. The copy is deleted (one undo step).
 * opts.base: a copy with every keyframe track removed is exported, so each layer renders its own design
 *   values. A plain export applies each track's resting value instead (a scale track that ends at 1.5
 *   exports the layer 1.5x too big). Cannot be combined with opts.time.
 */
async function exportOne(nodeId, opts) {
  const node = await getNode(nodeId);
  if (!node) throw new Error('node not found: ' + nodeId);
  if (typeof node.exportAsync !== 'function') throw new Error('node not exportable: ' + nodeId + ' (' + node.type + ')');

  const format = String(opts.format || 'PNG').toUpperCase();
  const settings = format === 'SVG'
    ? { format: 'SVG' }
    : { format: format, constraint: { type: 'SCALE', value: opts.scale || 1 } };
  // absBounds: the image covers exactly the layer's box (shadows outside it are cut, nothing is added),
  // so a pixel in the file maps to the design by scale alone. Used by atlas and 9-slice exports.
  if (opts.absBounds) settings.useAbsoluteBounds = true;

  const opaque = !!opts.opaque;
  const unclipped = !!opts.unclipped;
  const base = !!opts.base;
  if (base && opts.time != null) throw new Error('base and time cannot be combined: base removes the animation, time renders one moment of it');
  if (base && figma.editorType === 'dev') throw new Error('Dev Mode is read-only: a base export needs a temporary copy. Use a file you can edit.');
  if ((opaque || unclipped) && figma.editorType === 'dev') {
    throw new Error('Dev Mode is read-only: ' + (unclipped ? 'an unclipped export needs a temporary copy' : 'cannot change opacity')
      + '. Use a file you can edit.');
  }

  const toggled = [];
  const dimmed = [];
  if (opaque) {
    for (const n of translucentChain(node)) {
      const bv = n.boundVariables && n.boundVariables.opacity;
      dimmed.push({ n: n, opacity: n.opacity, varId: bv ? bv.id : null });
      n.opacity = 1;
    }
  }
  if (opts.forceVisible !== false) {
    const hidden = hiddenChain(node);
    if (hidden.length && figma.editorType === 'dev') {
      throw new Error('Dev Mode is read-only: cannot temporarily show hidden node ' + nodeId + ' (hidden layers: '
        + hidden.map((n) => n.name).join(' / ') + '); the export would be blank. Use a file you can edit.');
    }
    // remember a variable bound to `visible`: setting the property directly would drop the binding
    for (const n of hidden) {
      const bv = n.boundVariables && n.boundVariables.visible;
      toggled.push({ n: n, varId: bv ? bv.id : null });
      n.visible = true;
    }
  }
  try {
    let bytes, timeNote, baseNote;
    if (opts.time != null || unclipped || base) {
      const r = await exportCopy(node, opts.time != null ? Number(opts.time) : null, settings, { opaque: opaque, unclipped: unclipped, base: base });
      if (base) baseNote = r.stripped;
      bytes = r.bytes;
      if (opts.time != null) timeNote = r;
    } else bytes = await node.exportAsync(settings);
    const box = ('absoluteBoundingBox' in node && node.absoluteBoundingBox) || null;
    return {
      nodeId: nodeId,
      name: node.name,
      format: format,
      scale: settings.constraint ? settings.constraint.value : 1,
      // Design size, to check after saving whether the image was cropped/extended to renderBounds
      designW: box ? r2(box.width) : undefined,
      designH: box ? r2(box.height) : undefined,
      forcedVisible: toggled.length > 0,
      forcedOpaque: dimmed.length > 0 || undefined,
      unclipped: unclipped || undefined,
      base: base || undefined,
      stripped: baseNote,
      time: timeNote ? timeNote.time : undefined,
      animated: timeNote ? timeNote.animated : undefined,
      skipped: timeNote && timeNote.skipped.length ? timeNote.skipped : undefined,
      base64: figma.base64Encode(bytes),
    };
  } finally {
    for (const t of toggled) {
      const v = t.varId ? await figma.variables.getVariableByIdAsync(t.varId) : null;
      if (v) t.n.setBoundVariable('visible', v); else t.n.visible = false;
    }
    for (const d of dimmed) {
      const v = d.varId ? await figma.variables.getVariableByIdAsync(d.varId) : null;
      if (v) d.n.setBoundVariable('opacity', v); else d.n.opacity = d.opacity;
    }
  }
}

/** Removes every keyframe track from the copy (walking the original for the track list); returns how many layers had any. */
function stripTracks(orig, cl) {
  let n = 0;
  const props = Object.keys(orig.manualKeyframeTracks || {});
  if (props.length) {
    n++;
    for (const pr of props) { try { cl.removeManualKeyframeTrack(trackField(pr)); } catch (e) { /* clone may not carry it */ } }
  }
  if (orig.type === 'INSTANCE') return n; // instance sublayers cannot carry keyframes
  if ('children' in orig && 'children' in cl && orig.children.length === cl.children.length) {
    for (let i = 0; i < orig.children.length; i++) n += stripTracks(orig.children[i], cl.children[i]);
  }
  return n;
}

// ---------- Text overflow audit ----------
// For every text layer under a node: does the text fit its box, does a single word fit its width, is
// it cut by truncation / max lines / a clipping frame, and is its font installed? Text is measured on
// hidden temporary copies (one undo step), so the file is left unchanged. `grow` pads each text to
// grow x its length first, to check fit for longer translations.

function boxOf(b) { return b ? { x: r2(b.x), y: r2(b.y), w: r2(b.width), h: r2(b.height) } : undefined; }

function inside(outer, inner, tol) {
  return inner.x >= outer.x - tol && inner.y >= outer.y - tol
    && inner.x + inner.width <= outer.x + outer.width + tol
    && inner.y + inner.height <= outer.y + outer.height + tol;
}

/** Visible unless the text or an ancestor (up to root) is hidden or at opacity 0. */
function shownWithin(root, node) {
  let cur = node;
  while (cur) {
    if (cur.visible === false) return false;
    if (typeof cur.opacity === 'number' && cur.opacity === 0) return false;
    if (cur === root || cur.id === root.id) break;
    cur = cur.parent;
  }
  return true;
}

/** Pads text with letters to `grow` x its length by repeating its own characters (keeps the script and letter widths). */
function grownText(text, grow) {
  if (!(grow > 1) || !text || !/\p{L}/u.test(text)) return text; // numbers / symbols are not translated
  const target = Math.ceil(text.length * grow);
  let out = text;
  let i = 0;
  while (out.length < target) { const c = text[i % text.length]; out += c === '\n' ? ' ' : c; i++; }
  return out;
}

function longestWord(text) {
  let best = '';
  for (const w of String(text).split(/\s+/)) if (w.length > best.length) best = w;
  return best;
}

/** Height the text needs at its box width, its single-line width, and its longest word's width. */
function measureText(node, page, text) {
  const probe = node.clone();
  page.appendChild(probe);
  try {
    probe.visible = false;
    probe.x = -100000; probe.y = -100000;
    if (text !== node.characters) probe.characters = text;
    probe.textAutoResize = 'NONE';
    probe.resize(Math.max(1, node.width), Math.max(1, node.height));
    probe.textAutoResize = 'HEIGHT';
    const needH = probe.height;
    probe.textAutoResize = 'WIDTH_AND_HEIGHT';
    const lineW = probe.width;
    const word = longestWord(text);
    let wordW = 0;
    if (word) { probe.characters = word; wordW = probe.width; }
    return { needH: needH, lineW: lineW, word: word, wordW: wordW };
  } finally {
    probe.remove();
  }
}

async function auditText(rootId, opts) {
  const root = await getNode(rootId);
  if (!root) throw new Error('node not found: ' + rootId);
  const all = root.type === 'TEXT' ? [root]
    : ('findAllWithCriteria' in root ? root.findAllWithCriteria({ types: ['TEXT'] }) : []);
  const texts = opts.includeHidden ? all : all.filter((n) => shownWithin(root, n));
  const grow = Number(opts.grow) > 1 ? Number(opts.grow) : 1;
  const canMeasure = figma.editorType !== 'dev';
  const page = pageOf(root);
  const rootBox = root.absoluteBoundingBox;
  const tol = 0.5;
  const results = [];

  if (canMeasure && typeof figma.commitUndo === 'function') figma.commitUndo();
  try {
    for (const node of texts) {
      const issues = [];
      const box = node.absoluteBoundingBox;
      const mode = node.textAutoResize;
      const text = grownText(node.characters, grow);
      let m = null;
      if (node.hasMissingFont) issues.push({ code: 'MISSING_FONT', msg: 'font not installed; measurement skipped' });
      else if (!canMeasure) issues.push({ code: 'NOT_MEASURED', msg: 'Dev Mode is read-only; open a file you can edit to measure' });
      else {
        try { await loadNodeFonts(node); m = measureText(node, page, text); }
        catch (e) { issues.push({ code: 'NOT_MEASURED', msg: String((e && e.message) || e) }); }
      }
      if (m) {
        if ((mode === 'NONE' || mode === 'TRUNCATE') && m.needH > node.height + tol) {
          issues.push({ code: 'TOO_TALL', msg: 'needs ' + r2(m.needH) + 'px height, box is ' + r2(node.height) + 'px' });
        }
        if (mode !== 'WIDTH_AND_HEIGHT' && m.wordW > node.width + tol) {
          issues.push({ code: 'WORD_TOO_WIDE', msg: '"' + m.word.slice(0, 30) + '" is ' + r2(m.wordW) + 'px wide, box is ' + r2(node.width) + 'px (breaks mid-word)' });
        }
        if (mode === 'WIDTH_AND_HEIGHT' && grow > 1 && box && rootBox) {
          const grownBox = { x: box.x, y: box.y, width: m.lineW, height: box.height };
          if (!inside(rootBox, grownBox, tol)) issues.push({ code: 'GROWS_OUTSIDE', msg: 'auto-width text grows to ' + r2(m.lineW) + 'px and leaves the audited frame' });
        }
      }
      if (node.textTruncation === 'ENDING' || mode === 'TRUNCATE') {
        issues.push({ code: 'TRUNCATES', msg: m && m.needH > node.height + tol ? 'text is cut with an ellipsis' : 'truncation is on (fits now)' });
      }
      if (node.maxLines != null) issues.push({ code: 'MAX_LINES', msg: 'limited to ' + node.maxLines + ' line(s)' });
      if (box && rootBox && node !== root && !inside(rootBox, box, tol)) issues.push({ code: 'OUTSIDE_FRAME', msg: 'box extends outside the audited node' });
      if (box) {
        let cur = node.parent;
        while (cur && cur.type !== 'PAGE' && cur.type !== 'DOCUMENT') {
          if (cur.clipsContent && cur.absoluteBoundingBox && !inside(cur.absoluteBoundingBox, box, tol)) {
            issues.push({ code: 'CLIPPED', msg: 'cut by clipping frame "' + cur.name + '" (' + cur.id + ')' });
          }
          if (cur === root || cur.id === root.id) break;
          cur = cur.parent;
        }
      }
      const sizes = node.characters.length ? node.getStyledTextSegments(['fontSize']).map((g) => g.fontSize) : [node.fontSize];
      results.push({
        id: node.id, name: node.name,
        text: node.characters.length > 80 ? node.characters.slice(0, 77) + '...' : node.characters,
        box: boxOf(box), autoResize: mode,
        fontSizes: Array.from(new Set(sizes)).filter((v) => typeof v === 'number'),
        visible: shownWithin(root, node),
        need: m ? { height: r2(m.needH), lineWidth: r2(m.lineW), longestWord: m.word, wordWidth: r2(m.wordW) } : undefined,
        issues: issues,
      });
    }
  } finally {
    if (canMeasure && typeof figma.commitUndo === 'function') figma.commitUndo();
  }

  return {
    rootId: root.id, rootName: root.name, grow: grow,
    textCount: results.length, skippedHidden: all.length - texts.length,
    issueCount: results.reduce((n, r) => n + r.issues.length, 0),
    texts: results,
  };
}

// ---------- Export at a point on the timeline ----------
// Figma's export renders the static design, not a moment of the animation, and the plugin API has no
// playhead. So: clone the node, bake each animated layer's value at time t into the clone's static
// properties, export the clone, delete it. Clone + delete share one undo step (net: no change).
// Scale and rotation are applied around each layer's centre. Rotation keys are read as clockwise-positive.

function cubicBezierY(x1, y1, x2, y2, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bx = (t) => 3 * x1 * t * (1 - t) * (1 - t) + 3 * x2 * t * t * (1 - t) + t * t * t;
  const by = (t) => 3 * y1 * t * (1 - t) * (1 - t) + 3 * y2 * t * t * (1 - t) + t * t * t;
  let lo = 0, hi = 1, t = x;
  for (let k = 0; k < 40; k++) { t = (lo + hi) / 2; if (bx(t) < x) lo = t; else hi = t; }
  return by(t);
}

function easeOf(e) {
  if (!e) return EASINGS.LINEAR;
  const f = e.easingFunctionCubicBezier;
  if (f) return [f.x1, f.y1, f.x2, f.y2];
  return EASINGS[e.type] || EASINGS.LINEAR;
}

function trackValueAt(track, t) {
  const ks = (track.keyframes || []).slice().sort((a, b) => a.timelinePosition - b.timelinePosition);
  const val = (k) => k.value && k.value.value;
  if (!ks.length) return track.baseValue && track.baseValue.value;
  if (t <= ks[0].timelinePosition) return val(ks[0]);
  const last = ks[ks.length - 1];
  if (t >= last.timelinePosition) return val(last);
  let i = 0;
  while (i < ks.length - 2 && ks[i + 1].timelinePosition <= t) i++;
  const a = ks[i], b = ks[i + 1];
  const span = b.timelinePosition - a.timelinePosition;
  const pr = span > 0 ? (t - a.timelinePosition) / span : 1;
  const e = easeOf(a.easing); // easing runs from a key to the next
  const w = cubicBezierY(e[0], e[1], e[2], e[3], pr);
  const va = val(a), vb = val(b);
  if (typeof va === 'number') return va + (vb - va) * w;
  return { x: va.x + (vb.x - va.x) * w, y: va.y + (vb.y - va.y) * w };
}

function centreOf(n) {
  const m = n.relativeTransform;
  return { x: m[0][0] * n.width / 2 + m[0][1] * n.height / 2 + m[0][2], y: m[1][0] * n.width / 2 + m[1][1] * n.height / 2 + m[1][2] };
}

function placeCentre(n, c) {
  const m = n.relativeTransform;
  n.relativeTransform = [
    [m[0][0], m[0][1], c.x - (m[0][0] * n.width / 2 + m[0][1] * n.height / 2)],
    [m[1][0], m[1][1], c.y - (m[1][0] * n.width / 2 + m[1][1] * n.height / 2)],
  ];
}

function bakeAt(orig, cl, t, out) {
  const tracks = orig.manualKeyframeTracks || {};
  const props = Object.keys(tracks);
  if (props.length) {
    out.animated++;
    for (const pr of props) { try { cl.removeManualKeyframeTrack(trackField(pr)); } catch (e) { /* clone may not carry it */ } }
    const v = {};
    for (const pr of props) v[pr] = trackValueAt(tracks[pr], t);
    let sx = 1, sy = 1;
    if (v.SCALE_XY) { sx = v.SCALE_XY.x; sy = v.SCALE_XY.y; }
    if (typeof v.SCALE_X === 'number') sx = v.SCALE_X;
    if (typeof v.SCALE_Y === 'number') sy = v.SCALE_Y;
    if (typeof v.OPACITY === 'number') cl.opacity = Math.max(0, Math.min(1, v.OPACITY));
    if (Math.abs(sx) < 1e-3 || Math.abs(sy) < 1e-3) { cl.visible = false; return; }
    if (Math.abs(sx - 1) > 1e-4 || Math.abs(sy - 1) > 1e-4) {
      const c = centreOf(cl);
      if (Math.abs(sx - sy) < 1e-3 && typeof cl.rescale === 'function') cl.rescale(sx);
      else if (typeof cl.resize === 'function') cl.resize(Math.max(0.01, cl.width * sx), Math.max(0.01, cl.height * sy));
      else if (typeof cl.rescale === 'function') cl.rescale(Math.sqrt(Math.abs(sx * sy)));
      placeCentre(cl, c);
    }
    if (typeof v.ROTATION === 'number' && Math.abs(v.ROTATION) > 1e-4) {
      const c = centreOf(cl);
      cl.rotation = cl.rotation - v.ROTATION; // keys are clockwise-positive; the API's rotation is counter-clockwise
      placeCentre(cl, c);
    }
    if (typeof v.TRANSLATION_X === 'number') cl.x += v.TRANSLATION_X;
    if (typeof v.TRANSLATION_Y === 'number') cl.y += v.TRANSLATION_Y;
    for (const pr of props) {
      if (!/^(OPACITY|SCALE_XY|SCALE_X|SCALE_Y|ROTATION|TRANSLATION_X|TRANSLATION_Y)$/.test(pr) && out.skipped.indexOf(pr) < 0) out.skipped.push(pr);
    }
  }
  if (orig.type === 'INSTANCE') return; // instance sublayers cannot carry keyframes
  if ('children' in orig && 'children' in cl && orig.children.length === cl.children.length) {
    for (let i = 0; i < orig.children.length; i++) bakeAt(orig.children[i], cl.children[i], t, out);
  }
}

/**
 * Exports a temporary copy of the node: baked at time t (null = static design), optionally moved to
 * the page so no ancestor clips it, optionally at full opacity. Copy and delete are one undo step.
 */
async function exportCopy(node, t, settings, o) {
  if (t != null && !(t >= 0)) throw new Error('time must be >= 0 seconds');
  if (figma.editorType === 'dev') throw new Error('Dev Mode is read-only: this export needs a temporary copy. Use a file you can edit.');
  if (typeof node.clone !== 'function') throw new Error(node.type + ' cannot be copied for this export');
  if (typeof figma.commitUndo === 'function') figma.commitUndo();
  const cl = node.clone();
  const out = { time: t != null ? t : undefined, animated: 0, skipped: [] };
  try {
    if (t != null) bakeAt(node, cl, t, out);
    if (o && o.base) out.stripped = stripTracks(node, cl);
    if (o && o.unclipped) {
      // Same place on the page, but outside every frame: absoluteTransform keeps position and rotation.
      const abs = cl.absoluteTransform;
      pageOf(node).appendChild(cl);
      cl.relativeTransform = [[abs[0][0], abs[0][1], abs[0][2]], [abs[1][0], abs[1][1], abs[1][2]]];
    }
    if (o && o.opaque && 'opacity' in cl) cl.opacity = 1; // after baking: the track's own opacity is overridden too
    out.bytes = await cl.exportAsync(settings);
  } finally {
    cl.remove();
    if (typeof figma.commitUndo === 'function') figma.commitUndo();
  }
  return out;
}

// ============================================================
// Editing
// ============================================================
//
// One `edit` command takes a list of operations. Every request is validated in full first
// (a dry run that changes nothing). Only if `apply` is set, and validation passed, are the
// operations applied, as a single undo step. Only the properties listed below can be set:
// no arbitrary code is ever run.
//
// Operations:
//   { op: 'set',       node, props }
//   { op: 'create',    type, parent?, index?, props?, as? }   type: FRAME RECTANGLE ELLIPSE TEXT LINE POLYGON STAR COMPONENT
//   { op: 'instance',  component | componentKey, parent?, index?, props?, as? }
//   { op: 'duplicate', node, parent?, index?, props?, as? }
//   { op: 'move',      node, parent, index? }
//   { op: 'group',     nodes, name?, as? }
//   { op: 'delete',    node }
//   { op: 'select',    nodes }                                  select + zoom to nodes
//   { op: 'recolor',   node, map:{ '#hex':'#hex' } }             swap colours in fills/strokes/effects of a subtree
//   { op: 'component', node, props?, as? }                       turn an existing layer into a component (in place)
//   { op: 'variants',  nodes, parent?, props?, padding?, as? }   combine components into a component set
//                                                                (padding: px between variants and the set edge)
//   { op: 'variables', collection, modes:[..], vars:[{ name, type:'COLOR'|'FLOAT'|'STRING'|'BOOLEAN', values:{ mode: v } }] }
//   { op: 'bind',      node, colors?:{ '#hex': 'var name' }, fields?:{ prop: 'var name' }, collection, deep? }
//   { op: 'mode',      node, collection, mode }                  explicit variable mode for a frame / instance
//   { op: 'prop',      node, name, type:'TEXT'|'BOOLEAN'|'INSTANCE_SWAP'|'VARIANT', value, link?:[{ node, field }] }
//   { op: 'setprops',  node, values:{ name: value } }            set component properties on an instance
//   { op: 'annotate',  node, label }                             replace the node's Dev Mode annotations with one note
//                                                                (markdown; label null or '' clears them)
// A node is an id ("12:34") or "$name" for a node created earlier in the same request with `as`.

const TEXT_PROPS = new Set([
  'characters', 'fontSize', 'fontName', 'fontFamily', 'fontStyle', 'textAlignHorizontal', 'textAlignVertical',
  'textAutoResize', 'lineHeight', 'letterSpacing', 'textCase', 'textDecoration', 'paragraphSpacing', 'leadingTrim',
]);

// Assigned as-is; Figma validates the value.
const DIRECT_PROPS = new Set([
  'name', 'x', 'y', 'visible', 'locked', 'opacity', 'rotation',
  'cornerRadius', 'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius',
  'strokeWeight', 'strokeAlign', 'blendMode', 'clipsContent',
  'layoutMode', 'itemSpacing', 'counterAxisSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'primaryAxisAlignItems', 'counterAxisAlignItems', 'primaryAxisSizingMode', 'counterAxisSizingMode',
  'layoutSizingHorizontal', 'layoutSizingVertical', 'layoutWrap', 'layoutAlign', 'layoutGrow', 'layoutPositioning',
  'characters', 'fontSize', 'textAlignHorizontal', 'textAlignVertical', 'textAutoResize', 'textCase',
  'textDecoration', 'paragraphSpacing', 'leadingTrim',
  'constraints', 'exportSettings', 'description', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'strokesIncludedInLayout',
  'itemReverseZIndex', 'isMask', 'dashPattern', 'strokeCap', 'strokeJoin',
]);

const SPECIAL_PROPS = new Set([
  'fills', 'strokes', 'effects', 'lineHeight', 'letterSpacing', 'padding', 'width', 'height',
  'fontName', 'fontFamily', 'fontStyle',
]);

async function getCollection(name, apply, create) {
  if (!name) throw new Error('collection name required');
  const all = await figma.variables.getLocalVariableCollectionsAsync();
  let col = all.find((c) => c.name === name);
  if (!col && create && apply) col = figma.variables.createVariableCollection(name);
  return col || null;
}

async function localVars(col) {
  const out = {};
  const all = await figma.variables.getLocalVariablesAsync();
  for (const v of all) if (v.variableCollectionId === col.id) out[v.name] = v;
  return out;
}

const CREATORS = {
  FRAME: () => figma.createFrame(),
  RECTANGLE: () => figma.createRectangle(),
  ELLIPSE: () => figma.createEllipse(),
  TEXT: () => figma.createText(),
  LINE: () => figma.createLine(),
  POLYGON: () => figma.createPolygon(),
  STAR: () => figma.createStar(),
  COMPONENT: () => figma.createComponent(),
  SECTION: () => figma.createSection(),
};

const DEFAULT_FONT = { family: 'Inter', style: 'Regular' };

function parseColor(v) {
  if (typeof v !== 'string') throw new Error('colour must be a hex string like "#FF8800", got ' + JSON.stringify(v));
  let h = v.replace(/^#/, '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(h)) throw new Error('bad hex colour: ' + v);
  const n = (i) => parseInt(h.slice(i, i + 2), 16) / 255;
  return { color: { r: n(0), g: n(2), b: n(4) }, alpha: h.length === 8 ? n(6) : 1 };
}

/** Accepts "#hex", { type:'SOLID', color:'#hex', opacity }, { type:'GRADIENT_*', stops:[{pos, color}] }, or a raw Figma Paint */
function toPaints(v) {
  if (v === null) return [];
  const list = Array.isArray(v) ? v : [v];
  return list.map((p) => {
    if (typeof p === 'string') {
      const c = parseColor(p);
      return { type: 'SOLID', color: c.color, opacity: c.alpha };
    }
    if (p && p.type === 'SOLID' && typeof p.color === 'string') {
      const c = parseColor(p.color);
      return { type: 'SOLID', color: c.color, opacity: p.opacity !== undefined ? p.opacity : c.alpha, visible: p.visible !== false };
    }
    if (p && typeof p.type === 'string' && p.type.indexOf('GRADIENT') === 0 && Array.isArray(p.stops)) {
      return {
        type: p.type,
        gradientTransform: p.gradientTransform || [[1, 0, 0], [0, 1, 0]],
        gradientStops: p.stops.map((s) => {
          const c = parseColor(s.color);
          return { position: s.pos, color: { r: c.color.r, g: c.color.g, b: c.color.b, a: c.alpha } };
        }),
      };
    }
    // Image from local file: the CLI reads {type:'IMAGE', file} and sends the bytes as base64 in `bytes`.
    if (p && p.type === 'IMAGE' && typeof p.bytes === 'string') {
      const img = figma.createImage(figma.base64Decode(p.bytes));
      return { type: 'IMAGE', imageHash: img.hash, scaleMode: p.scaleMode || 'FILL', visible: p.visible !== false };
    }
    if (p && typeof p.type === 'string') return p;
    throw new Error('bad paint: ' + JSON.stringify(p));
  });
}

/** Accepts the same shape the read side reports: { type, radius, color, opacity, offset, spread } */
function toEffects(v) {
  if (v === null) return [];
  const list = Array.isArray(v) ? v : [v];
  return list.map((e) => {
    if (!e || typeof e.type !== 'string') throw new Error('bad effect: ' + JSON.stringify(e));
    if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
      const c = parseColor(e.color || '#000000');
      const fx = {
        type: e.type,
        color: { r: c.color.r, g: c.color.g, b: c.color.b, a: e.opacity !== undefined ? e.opacity : c.alpha },
        offset: e.offset || { x: 0, y: 4 },
        radius: e.radius !== undefined ? e.radius : 4,
        spread: e.spread || 0,
        visible: e.visible !== false,
        blendMode: e.blendMode || 'NORMAL',
      };
      // drop shadows on translucent layers: false keeps the shadow from tinting through the fill
      if (e.type === 'DROP_SHADOW' && e.showShadowBehindNode !== undefined) fx.showShadowBehindNode = !!e.showShadowBehindNode;
      return fx;
    }
    if (e.type === 'LAYER_BLUR' || e.type === 'BACKGROUND_BLUR') {
      return { type: e.type, radius: e.radius !== undefined ? e.radius : 4, visible: e.visible !== false };
    }
    throw new Error('unsupported effect type: ' + e.type);
  });
}

/** 24 -> pixels, "150%" -> percent, "AUTO" -> auto */
function toLineHeight(v) {
  if (typeof v === 'number') return { unit: 'PIXELS', value: v };
  if (v === 'AUTO') return { unit: 'AUTO' };
  if (typeof v === 'string' && /^[\d.]+%$/.test(v)) return { unit: 'PERCENT', value: parseFloat(v) };
  throw new Error('lineHeight must be a number (px), "150%" or "AUTO"');
}

/** 1.5 -> pixels, "2%" -> percent */
function toLetterSpacing(v) {
  if (typeof v === 'number') return { unit: 'PIXELS', value: v };
  if (typeof v === 'string' && /^-?[\d.]+%$/.test(v)) return { unit: 'PERCENT', value: parseFloat(v) };
  throw new Error('letterSpacing must be a number (px) or "2%"');
}

function convertProp(k, v) {
  switch (k) {
    case 'fills': case 'strokes': return toPaints(v);
    case 'effects': return toEffects(v);
    case 'lineHeight': return toLineHeight(v);
    case 'letterSpacing': return toLetterSpacing(v);
    case 'padding': {
      const a = typeof v === 'number' ? [v, v, v, v] : v;
      if (!Array.isArray(a) || a.length !== 4 || a.some((x) => typeof x !== 'number')) {
        throw new Error('padding must be a number or [top, right, bottom, left]');
      }
      return a;
    }
    case 'width': case 'height':
      if (typeof v !== 'number' || !(v >= 0.01)) throw new Error(k + ' must be a number >= 0.01');
      return v;
    case 'fontName':
      if (!v || typeof v.family !== 'string' || typeof v.style !== 'string') {
        throw new Error('fontName must be { "family": "...", "style": "..." }');
      }
      return { family: v.family, style: v.style };
    case 'fontFamily': case 'fontStyle': case 'characters': case 'name':
      return String(v);
    default:
      if (!DIRECT_PROPS.has(k)) throw new Error('unknown or unsupported property: ' + k);
      return v;
  }
}

/** Throws if a property does not apply to this kind of layer */
function checkApplies(node, k) {
  const type = node.type;
  if (TEXT_PROPS.has(k)) {
    if (type !== 'TEXT') throw new Error(k + ' only applies to text layers, not ' + type);
    return;
  }
  if (node.__dry) return; // planned node: type-level check only
  if (k === 'width' || k === 'height') {
    if (typeof node.resize !== 'function' && typeof node.resizeWithoutConstraints !== 'function') throw new Error(k + ' cannot be set on ' + type);
    return;
  }
  if (k === 'padding') k = 'paddingTop';
  if (!(k in node)) throw new Error(k + ' does not apply to ' + type);
}

function currentFont(node) {
  return isMixed(node.fontName) ? node.getRangeFontName(0, 1) : node.fontName;
}

async function loadNodeFonts(node) {
  if (node.hasMissingFont) throw new Error('text layer ' + node.id + ' uses a font that is not installed, so its text cannot be edited');
  const len = node.characters.length;
  const fonts = len ? node.getRangeAllFontNames(0, len) : [node.fontName];
  await Promise.all(fonts.map((f) => figma.loadFontAsync(f)));
}

/**
 * x / y of a layer mean the top-left of its bounding box in its parent's space (what `dump` reports). Figma's own
 * node.x / node.y is the transform origin, which differs from the box for a rotated or flipped layer (a group flipped
 * vertically has its origin at the bottom). Returns origin - box top-left for `k`; 0 for an unrotated layer.
 */
function boxOffset(node, k) {
  try {
    const t = node.absoluteTransform, b = node.absoluteBoundingBox;
    if (!t || !b) return 0;
    const d = k === 'x' ? t[0][2] - b.x : t[1][2] - b.y;
    return Math.abs(d) > 0.01 ? d : 0;
  } catch (_) {
    return 0;
  }
}

function currentValue(node, k) {
  try {
    if (k === 'fills' || k === 'strokes') return summarizeFills(node[k]) || [];
    if (k === 'effects') return (node.effects || []).map((e) => e.type);
    if (k === 'padding') return [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft];
    if (k === 'fontName') return currentFont(node);
    if (k === 'fontFamily') return currentFont(node).family;
    if (k === 'fontStyle') return currentFont(node).style;
    if (k === 'x' || k === 'y') return r2(node[k] - boxOffset(node, k));
    const v = node[k];
    if (isMixed(v)) return 'MIXED';
    if (typeof v === 'number') return r2(v);
    if (typeof v === 'string' && v.length > 80) return v.slice(0, 80) + '…';
    return v;
  } catch (_) {
    return undefined;
  }
}

// layoutMode first so auto-layout properties apply to an auto-layout frame
const PROP_ORDER = (a, b) => (a === 'layoutMode' ? -1 : b === 'layoutMode' ? 1 : 0);

/**
 * Validates `props` against `node`; when `apply` is true also writes them.
 * Returns [{ prop, from, to }].
 */
async function applyProps(node, props, apply, ctx) {
  if (props == null) return [];
  if (typeof props !== 'object' || Array.isArray(props)) throw new Error('props must be an object');
  const keys = Object.keys(props).sort(PROP_ORDER);
  const conv = {};
  for (const k of keys) {
    conv[k] = convertProp(k, props[k]);
    checkApplies(node, k);
  }

  // Fonts: text can only change once every font it uses is loaded
  let targetFont = null;
  if (conv.fontName) targetFont = conv.fontName;
  else if (conv.fontFamily || conv.fontStyle) {
    const cur = node.__dry ? DEFAULT_FONT : currentFont(node);
    targetFont = { family: conv.fontFamily || cur.family, style: conv.fontStyle || cur.style };
  }
  if (targetFont) await figma.loadFontAsync(targetFont); // throws if the font is not available
  if (node.type === 'TEXT' && !node.__dry && keys.some((k) => TEXT_PROPS.has(k))) await loadNodeFonts(node);

  const changes = keys.map((k) => ({ prop: k, from: node.__dry ? undefined : currentValue(node, k), to: props[k] }));
  if (!apply) return changes;

  if (targetFont) { node.fontName = targetFont; ctx.mutated = true; }
  for (const k of keys) {
    if (k === 'fontName' || k === 'fontFamily' || k === 'fontStyle') continue;
    const v = conv[k];
    const rs = typeof node.resize === 'function' ? node.resize.bind(node) : node.resizeWithoutConstraints.bind(node);
    if (k === 'width') rs(v, node.height);
    else if (k === 'height') rs(node.width, v);
    else if (k === 'padding') {
      node.paddingTop = v[0]; node.paddingRight = v[1]; node.paddingBottom = v[2]; node.paddingLeft = v[3];
    } else if (k === 'x' || k === 'y') node[k] = v + boxOffset(node, k);
    else node[k] = v;
    if ((k === 'width' || k === 'height') && Math.abs(node[k] - v) > 0.5 && String(node.id).indexOf('I') === 0) {
      // Figma can ignore size overrides on layers inside instances without an error: say so instead of reporting success
      throw new Error('Figma ignored the ' + k + ' change on ' + node.id + ' "' + node.name + '" (a layer inside an instance; it stays '
        + Math.round(node[k]) + '). Bind the main component layer\'s ' + k + ' to a FLOAT variable (ops variables + bind fields)'
        + ' and give each instance its own mode (op mode). README: "Sizes inside instances".');
    }
    ctx.mutated = true;
  }
  for (const k of ['x', 'y']) {
    if (!(k in conv)) continue;
    const want = conv[k] + boxOffset(node, k); // a resize can move the box: put it back where it was asked to be
    if (Math.abs(node[k] - want) > 0.01) node[k] = want;
  }
  return changes;
}

function pageOf(node) {
  let cur = node;
  while (cur && cur.type !== 'PAGE') cur = cur.parent;
  return cur;
}

function insertInto(parent, node, index) {
  if (typeof parent.appendChild !== 'function') throw new Error(parent.type + ' cannot contain layers');
  if (index == null) parent.appendChild(node);
  else parent.insertChild(index, node);
}

function checkContainer(parent) {
  if (parent.__dry) {
    if (['FRAME', 'COMPONENT', 'SECTION'].indexOf(parent.type) < 0) throw new Error(parent.type + ' cannot contain layers');
    return;
  }
  if (typeof parent.appendChild !== 'function') throw new Error(parent.type + ' "' + parent.name + '" cannot contain layers');
}

function checkRemovable(node) {
  if (node.type === 'PAGE' || node.type === 'DOCUMENT') throw new Error('pages and the document cannot be moved or deleted here');
}

const describe = (n) => ({ id: n.__dry ? '(new)' : n.id, name: n.name, type: n.type });

// ---------- Motion (keyframe animation) ----------
// Figma keeps per-node keyframe tracks keyed by property name (OPACITY, SCALE_XY, ROTATION, TRANSLATION_X, ...).
// Times are seconds on the owning timeline (the top frame, or the component set for components).

const EASINGS = {
  LINEAR: [0, 0, 1, 1],
  EASE_IN: [0.42, 0, 1, 1],
  EASE_OUT: [0, 0, 0.58, 1],
  EASE_IN_AND_OUT: [0.42, 0, 0.58, 1],
  EASE_OUT_BACK: [0.45, 1.45, 0.8, 1],
};

function toEasing(e) {
  if (e == null) return { type: 'LINEAR', easingFunctionCubicBezier: { x1: 0, y1: 0, x2: 1, y2: 1 } };
  if (Array.isArray(e)) {
    if (e.length !== 4 || e.some((v) => typeof v !== 'number')) throw new Error('easing [x1, y1, x2, y2] needs 4 numbers');
    return { type: 'CUSTOM_CUBIC_BEZIER', easingFunctionCubicBezier: { x1: e[0], y1: e[1], x2: e[2], y2: e[3] } };
  }
  if (typeof e === 'object' && e.type) return e; // already Figma-shaped (e.g. copied from a read)
  const name = String(e).toUpperCase().replace(/[\s-]/g, '_');
  const b = EASINGS[name];
  if (!b) throw new Error('unknown easing "' + e + '" (use ' + Object.keys(EASINGS).join(', ') + ' or [x1, y1, x2, y2])');
  return { type: name, easingFunctionCubicBezier: { x1: b[0], y1: b[1], x2: b[2], y2: b[3] } };
}

// prop (optional): the track's property. *_XY properties take VECTOR values, so a plain number n
// becomes { x: n, y: n } (a uniform scale); other properties reject {x, y}.
function toMotionValue(v, prop) {
  const xy = !!prop && /_XY$/.test(prop);
  if (v && typeof v === 'object' && v.type && 'value' in v) {
    if (xy && v.type === 'FLOAT' && typeof v.value === 'number') return { type: 'VECTOR', value: { x: v.value, y: v.value } };
    return v; // already Figma-shaped
  }
  if (typeof v === 'number') return xy ? { type: 'VECTOR', value: { x: v, y: v } } : { type: 'FLOAT', value: v };
  if (v && typeof v === 'object' && typeof v.x === 'number' && typeof v.y === 'number') {
    if (prop && !xy) throw new Error(prop + ' takes a number, not {x, y}');
    return { type: 'VECTOR', value: { x: v.x, y: v.y } };
  }
  throw new Error('keyframe value must be a number or {x, y}');
}

function defaultBase(prop) {
  if (prop === 'OPACITY') return { type: 'FLOAT', value: 1 };
  if (/^SCALE/.test(prop)) return /_XY$/.test(prop) ? { type: 'VECTOR', value: { x: 1, y: 1 } } : { type: 'FLOAT', value: 1 };
  return { type: 'FLOAT', value: 0 };
}

const trackField = (prop) => ({ type: 'PROPERTY', name: prop });

function checkMotion(node) {
  if (node.__dry) return;
  if (typeof node.applyManualKeyframeTrack !== 'function') throw new Error(node.type + ' "' + node.name + '" cannot hold keyframes');
  // Figma refuses keyframes on layers inside an instance; catch it in the preview, not half-way through an apply
  if (/^I.*;/.test(node.id)) throw new Error('"' + node.name + '" is inside an instance; Figma cannot animate instance sublayers. '
    + 'Animate the instance itself, or hide this layer and animate a copy placed over it.');
}

// Keyframe changes are not recorded in Figma's undo history. Each motion change made during an apply is
// journalled here so a failed request can put the previous tracks back itself, instead of calling
// figma.triggerUndo(), which would undo the *previous* request when only motion had changed.
function journalTrack(ctx, node, prop) {
  if (!ctx.motion) return;
  const t = node.manualKeyframeTracks && node.manualKeyframeTracks[prop];
  ctx.motion.push({ node: node, prop: prop,
    prev: t ? { baseValue: t.baseValue, keyframes: t.keyframes.map((f) => ({ timelinePosition: f.timelinePosition, value: f.value, easing: f.easing })) } : null });
}

function journalTimeline(ctx, node, tl) {
  if (ctx.motion) ctx.motion.push({ node: node, timeline: tl.id, duration: tl.duration });
}

function restoreMotion(ctx) {
  let failed = 0;
  for (const j of (ctx.motion || []).slice().reverse()) {
    try {
      if (j.node.removed) continue;
      if (j.timeline) { j.node.setTimelineDuration(j.timeline, j.duration); continue; }
      if (j.prev) j.node.applyManualKeyframeTrack(trackField(j.prop), j.prev);
      else if (j.node.manualKeyframeTracks && j.node.manualKeyframeTracks[j.prop]) j.node.removeManualKeyframeTrack(trackField(j.prop));
    } catch (e) { failed++; }
  }
  return failed;
}

function tracksOf(node) {
  const t = node.manualKeyframeTracks || {};
  const out = {};
  for (const k of Object.keys(t)) {
    out[k] = {
      base: t[k].baseValue && t[k].baseValue.value,
      keys: t[k].keyframes.map((f) => ({ t: f.timelinePosition, v: f.value && f.value.value, ease: f.easing && f.easing.type })),
    };
  }
  return out;
}

/** Same keyframes, moved by `by` seconds and/or stretched by `scale`; keys outside [0, maxTime] are dropped. */
function retimed(track, by, scale, maxTime) {
  const keys = track.keyframes
    .map((f) => ({ easing: f.easing, value: f.value, timelinePosition: Math.round((f.timelinePosition * scale + by) * 1000) / 1000 }))
    .filter((f) => f.timelinePosition >= 0 && (maxTime == null || f.timelinePosition <= maxTime));
  return { baseValue: track.baseValue, keyframes: keys };
}

async function runOps(ops, apply, ctx) {
  if (figma.editorType === 'dev') throw new Error('Dev Mode is read-only. Open the file in Design mode to edit.');
  const refs = {};
  const results = [];

  // child path: "Name" = first descendant with that name; ["A", "B"] = first "A", then first "B" inside it;
  // ">Name" = direct child only (when a deeper layer has the same name)
  const descend = (node, child) => {
    for (const raw of Array.isArray(child) ? child : [child]) {
      const direct = typeof raw === 'string' && raw[0] === '>';
      const nm = direct ? raw.slice(1) : raw;
      const hit = direct ? ('children' in node ? node.children.find((n) => n.name === nm) || null : null)
        : ('findOne' in node ? node.findOne((n) => n.name === nm) : null);
      if (!hit) throw new Error('no child "' + nm + '" inside ' + node.name);
      node = hit;
    }
    return node;
  };
  const resolve = async (ref, what) => {
    if (ref == null || ref === '') throw new Error(what + ' is required');
    if (typeof ref === 'string' && ref[0] === '$') {
      const n = refs[ref.slice(1)];
      if (!n) throw new Error('unknown reference ' + ref + ' (create it earlier in the same request with "as")');
      return n;
    }
    const n = await getNode(String(ref));
    if (!n) throw new Error(what + ' not found: ' + ref);
    return n;
  };
  let lastMade = null;
  const remember = (o, node) => {
    lastMade = node;
    if (o.as == null) return;
    if (typeof o.as !== 'string' || !/^\w+$/.test(o.as)) throw new Error('"as" must be a simple name like "card"');
    if (refs[o.as]) throw new Error('"as" name used twice: ' + o.as);
    refs[o.as] = node;
  };
  const planned = (type, name) => ({ __dry: true, type: type, name: name || type });

  for (let i = 0; i < ops.length; i++) {
    const o = ops[i] || {};
    try {
      if (o.child != null && CHILD_OPS.indexOf(o.op) < 0) {
        throw new Error('"child" is not supported by ' + o.op + '; pass the layer id as node instead');
      }
      const guard = apply ? await snapshotGroups(o, resolve, descend) : null;
      const before = results.length;
      lastMade = null;
      await runOne(o, i);
      if (apply) ctx.done = i + 1;
      if (guard) {
        let target = ['create', 'duplicate', 'instance'].indexOf(o.op) >= 0 ? lastMade : null;
        if (!target && o.node != null && o.child == null && o.op === 'set') { try { target = await resolve(o.node, 'node'); } catch (e) { target = null; } }
        const fixed = restoreGroups(guard, o, refs, target);
        if (fixed && results.length > before) results[results.length - 1].note =
          ((results[results.length - 1].note ? results[results.length - 1].note + '; ' : '') + 'kept ' + fixed + ' grouped layer(s) in place');
      }
    } catch (e) {
      throw new Error('operation #' + (i + 1) + ' (' + o.op + '): ' + String((e && e.message) || e));
    }
  }
  return results;

  async function runOne(o, i) {
      switch (o.op) {
        case 'set': {
          // { op:'set', node, props, child? } -> child: descendant name or [name, ...] path (descend)
          let node = await resolve(o.node, 'node');
          if (o.child != null) {
            // dry run: a node planned earlier in the batch has no real children yet, so check the child at apply time
            try { node = descend(node, o.child); } catch (e) {
              if (apply) throw e;
              results.push({ i: i + 1, op: 'set', child: o.child, note: 'child checked at apply' });
              break;
            }
          }
          const changes = await applyProps(node, o.props, apply, ctx);
          results.push(Object.assign({ i: i + 1, op: 'set', changes: changes }, describe(node)));
          break;
        }

        case 'create': {
          const type = String(o.type || '').toUpperCase();
          if (!CREATORS[type]) throw new Error('type must be one of ' + Object.keys(CREATORS).join(', '));
          const parent = o.parent != null ? await resolve(o.parent, 'parent') : figma.currentPage;
          checkContainer(parent);
          let node;
          if (!apply) {
            node = planned(type, o.props && o.props.name);
          } else {
            node = CREATORS[type]();
            ctx.mutated = true; ctx.created.push(node);
            insertInto(parent, node, o.index);
            if (type === 'TEXT') { await figma.loadFontAsync(DEFAULT_FONT); node.fontName = DEFAULT_FONT; }
          }
          const changes = await applyProps(node, o.props, apply, ctx);
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'create', changes: changes, note: 'in "' + parent.name + '"' }, describe(node)));
          break;
        }

        case 'svg': {
          // { op:'svg', parent, index?, svg:'<svg ...>', props?, as? } -> editable vector frame from SVG markup
          if (typeof o.svg !== 'string' || o.svg.indexOf('<svg') < 0) throw new Error('svg: give SVG markup in "svg"');
          const parent = o.parent != null ? await resolve(o.parent, 'parent') : figma.currentPage;
          checkContainer(parent);
          let node;
          if (!apply) node = planned('FRAME', o.props && o.props.name);
          else {
            node = figma.createNodeFromSvg(o.svg);
            ctx.mutated = true; ctx.created.push(node);
            insertInto(parent, node, o.index);
          }
          const changes = await applyProps(node, o.props, apply, ctx);
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'svg', changes: changes, note: 'in "' + parent.name + '"' }, describe(node)));
          break;
        }

        case 'instance': {
          const parent = o.parent != null ? await resolve(o.parent, 'parent') : figma.currentPage;
          checkContainer(parent);
          let comp = null;
          if (o.component != null) {
            comp = await resolve(o.component, 'component');
            if (comp.type === 'COMPONENT_SET') comp = comp.defaultVariant;
            if (!comp || comp.type !== 'COMPONENT') throw new Error('component must be a component or component set');
          } else if (typeof o.componentKey !== 'string') {
            throw new Error('give "component" (node id) or "componentKey" (library key)');
          }
          let node;
          if (!apply) {
            node = planned('INSTANCE', (o.props && o.props.name) || (comp ? comp.name : 'library component ' + o.componentKey));
          } else {
            if (!comp) comp = await figma.importComponentByKeyAsync(o.componentKey);
            node = comp.createInstance();
            ctx.mutated = true; ctx.created.push(node);
            insertInto(parent, node, o.index);
          }
          const changes = await applyProps(node, o.props, apply, ctx);
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'instance', changes: changes, note: 'in "' + parent.name + '"' }, describe(node)));
          break;
        }

        case 'recolor': {
          // { op:'recolor', node, map:{ '#RRGGBB': '#RRGGBB' } } swaps SOLID colours and gradient stop colours in fills
          // and strokes, and shadow colours in effects, of the whole subtree, keeping opacity, gradient direction and every other property.
          const root = await resolve(o.node, 'node');
          const map = {};
          for (const k in (o.map || {})) map[String(k).replace(/^#/, '').toUpperCase()] = parseColor(o.map[k]).color;
          const key = (c) => toHex(c).replace(/^#/, '').slice(0, 6).toUpperCase();
          const swap = (paints) => {
            let changed = false;
            const out = paints.map((p) => {
              if (p.type === 'SOLID' && map[key(p.color)]) { changed = true; return Object.assign({}, p, { color: map[key(p.color)] }); }
              if (p.type && p.type.indexOf('GRADIENT') === 0 && p.gradientStops) {
                let hit = false;
                const stops = p.gradientStops.map((st) => {
                  const m = map[key(st.color)];
                  if (!m) return st;
                  hit = true;
                  return Object.assign({}, st, { color: { r: m.r, g: m.g, b: m.b, a: st.color.a } });
                });
                if (hit) { changed = true; return Object.assign({}, p, { gradientStops: stops }); }
              }
              return p;
            });
            return changed ? out : null;
          };
          let count = 0;
          const walk = (n) => {
            for (const prop of ['fills', 'strokes']) {
              if (prop in n && Array.isArray(n[prop])) {
                const r = swap(n[prop]);
                if (r) { count++; if (apply) n[prop] = r; }
              }
            }
            if ('effects' in n && Array.isArray(n.effects) && n.effects.some((e) => e.color && map[key(e.color)])) {
              count++;
              if (apply) n.effects = n.effects.map((e) => {
                const m = e.color && map[key(e.color)];
                return m ? Object.assign({}, e, { color: { r: m.r, g: m.g, b: m.b, a: e.color.a } }) : e;
              });
            }
            if ('children' in n) n.children.forEach(walk);
          };
          walk(root);
          if (apply && count) ctx.mutated = true;
          results.push(Object.assign({ i: i + 1, op: 'recolor', changes: [{ prop: 'paint lists recoloured', to: count }] }, describe(root)));
          break;
        }

        case 'component': {
          const src = await resolve(o.node, 'node');
          let node = src;
          if (apply) {
            if (src.type === 'COMPONENT') node = src;
            else { node = figma.createComponentFromNode(src); ctx.mutated = true; }
          } else node = planned('COMPONENT', src.name);
          const changes = await applyProps(node, o.props, apply, ctx);
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'component', changes: changes }, describe(node)));
          break;
        }

        case 'variants': {
          const nodes = [];
          for (const n of o.nodes || []) nodes.push(await resolve(n, 'node'));
          if (nodes.length < 1) throw new Error('variants needs at least one component');
          for (const n of nodes) if (!n.__dry && n.type !== 'COMPONENT') throw new Error(n.id + ' is ' + n.type + ', not a COMPONENT');
          const parent = o.parent != null ? await resolve(o.parent, 'parent') : nodes[0].parent;
          let node;
          if (apply) { node = figma.combineAsVariants(nodes, parent); ctx.mutated = true; }
          else node = planned('COMPONENT_SET', o.props && o.props.name);
          // padding: inset the variants so the set's (dashed) outline does not touch them
          const pad = o.padding != null ? Number(o.padding) : 0;
          if (apply && pad > 0 && node.layoutMode === 'NONE') {
            let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
            for (const c of node.children) {
              minx = Math.min(minx, c.x); miny = Math.min(miny, c.y);
              maxx = Math.max(maxx, c.x + c.width); maxy = Math.max(maxy, c.y + c.height);
            }
            const dx = pad - minx, dy = pad - miny;
            for (const c of node.children) { c.x += dx; c.y += dy; }
            node.resizeWithoutConstraints(maxx + dx + pad, maxy + dy + pad);
          }
          const changes = await applyProps(node, o.props, apply, ctx);
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'variants', changes: changes, padding: pad || undefined }, describe(node)));
          break;
        }

        case 'variables': {
          const col = await getCollection(o.collection, apply, true);
          const modeIds = {};
          const wanted = o.modes || [];
          if (apply) {
            wanted.forEach((m, mi) => {
              let mode = col.modes.find((x) => x.name === m);
              if (!mode) {
                if (mi === 0 && col.modes.length === 1 && !wanted.includes(col.modes[0].name)) { col.renameMode(col.modes[0].modeId, m); mode = { modeId: col.modes[0].modeId, name: m }; }
                else { const id = col.addMode(m); mode = { modeId: id, name: m }; }
              }
              modeIds[m] = mode.modeId;
            });
            col.modes.forEach((m) => { modeIds[m.name] = m.modeId; });
          }
          const existing = apply ? await localVars(col) : {};
          let made = 0, updated = 0;
          for (const v of o.vars || []) {
            const type = String(v.type || 'COLOR').toUpperCase();
            if (!apply) continue;
            let variable = existing[v.name];
            if (!variable) { variable = figma.variables.createVariable(v.name, col, type); made++; } else updated++;
            if (v.scopes) variable.scopes = v.scopes;
            for (const m in (v.values || {})) {
              if (!(m in modeIds)) throw new Error('variable ' + v.name + ': unknown mode ' + m);
              let val = v.values[m];
              if (type === 'COLOR') { const c = parseColor(val); val = { r: c.color.r, g: c.color.g, b: c.color.b, a: c.alpha }; }
              variable.setValueForMode(modeIds[m], val);
            }
          }
          if (apply) ctx.mutated = true;
          results.push({ i: i + 1, op: 'variables', id: apply ? col.id : '(new)', name: o.collection, type: 'VARIABLE_COLLECTION',
            changes: [{ prop: 'modes', to: wanted.join(', ') }, { prop: 'variables created / updated', to: made + ' / ' + updated }] });
          break;
        }

        case 'bind': {
          const root = await resolve(o.node, 'node');
          const col = await getCollection(o.collection, apply, false);
          const vars = col ? await localVars(col) : {};
          const want = (name) => { const v = vars[name]; if (!v) throw new Error('no variable "' + name + '" in ' + o.collection); return v; };
          const cmap = {};
          for (const k in (o.colors || {})) cmap[String(k).replace(/^#/, '').toUpperCase()] = o.colors[k];
          const key = (c) => toHex(c).replace(/^#/, '').slice(0, 6).toUpperCase();
          let count = 0;
          const bindPaints = (n, prop) => {
            if (!(prop in n) || !Array.isArray(n[prop])) return;
            let hit = false;
            const out = n[prop].map((p) => {
              if (p.type === 'SOLID' && cmap[key(p.color)]) {
                hit = true;
                return apply ? figma.variables.setBoundVariableForPaint(p, 'color', want(cmap[key(p.color)])) : p;
              }
              if (p.type && p.type.indexOf('GRADIENT') === 0 && p.gradientStops && p.gradientStops.some((st) => cmap[key(st.color)] && !(st.color.a < 0.99))) {
                hit = true;
                if (!apply) return p;
                const stops = p.gradientStops.map((st) => {
                  const name = cmap[key(st.color)];
                  // a variable carries its own alpha: binding a translucent stop would make it opaque, so leave it raw
                  if (!name || (st.color.a !== undefined && st.color.a < 0.99)) return st;
                  return { position: st.position, color: st.color, boundVariables: { color: figma.variables.createVariableAlias(want(name)) } };
                });
                return Object.assign({}, p, { gradientStops: stops });
              }
              return p;
            });
            if (hit) { count++; if (apply) n[prop] = out; }
          };
          const bindEffects = (n) => {
            if (!('effects' in n) || !Array.isArray(n.effects) || !n.effects.some((e) => e.color && cmap[key(e.color)] && !(e.color.a < 0.99))) return;
            count++;
            if (apply) n.effects = n.effects.map((e) => (e.color && cmap[key(e.color)] && !(e.color.a < 0.99)
              ? figma.variables.setBoundVariableForEffect(e, 'color', want(cmap[key(e.color)])) : e));
          };
          const walk = (n) => {
            bindPaints(n, 'fills'); bindPaints(n, 'strokes'); bindEffects(n);
            for (const f in (o.fields || {})) {
              if (n === root || o.deepFields) {
                if (!(f in n) && !n.__dry) throw new Error(f + ' does not apply to ' + n.type);
                count++;
                if (apply) n.setBoundVariable(f, want(o.fields[f]));
              }
            }
            // nested instances take their colours from their own main component: never override them here
            if (o.deep !== false && 'children' in n && (n === root || n.type !== 'INSTANCE')) n.children.forEach(walk);
          };
          walk(root);
          if (apply && count) ctx.mutated = true;
          results.push(Object.assign({ i: i + 1, op: 'bind', changes: [{ prop: 'bindings', to: count }] }, describe(root)));
          break;
        }

        case 'readvars': {
          // read-only: every variable of a collection with its value per mode (colours as #RRGGBB[AA])
          const col = await getCollection(o.collection, false, false);
          if (!col) throw new Error('no variable collection "' + o.collection + '"');
          const vars = await localVars(col);
          const hx = (x) => Math.round(x * 255).toString(16).padStart(2, '0').toUpperCase();
          const changes = [{ prop: 'modes', to: col.modes.map((m) => m.name).join(', ') }];
          for (const name of Object.keys(vars).sort()) {
            const v = vars[name], vals = {};
            for (const m of col.modes) {
              const val = v.valuesByMode[m.modeId];
              vals[m.name] = val && typeof val === 'object' && 'r' in val
                ? '#' + hx(val.r) + hx(val.g) + hx(val.b) + (val.a !== undefined && val.a < 1 ? hx(val.a) : '')
                : val && val.type === 'VARIABLE_ALIAS' ? 'alias:' + val.id : val;
            }
            changes.push({ prop: name, to: vals });
          }
          results.push({ i: i + 1, op: 'readvars', id: col.id, name: o.collection, type: 'VARIABLE_COLLECTION', changes: changes });
          break;
        }

        case 'libinfo': {
          // read-only: local variable collections, local styles, and how many nodes under o.node (default: current page)
          // use a style or a bound variable
          const hx = (x) => Math.round(x * 255).toString(16).padStart(2, '0').toUpperCase();
          const col2hex = (c) => '#' + hx(c.r) + hx(c.g) + hx(c.b);
          const changes = [];
          const cols = await figma.variables.getLocalVariableCollectionsAsync();
          const allVars = await figma.variables.getLocalVariablesAsync();
          for (const c of cols) changes.push({ prop: 'collection', to: { id: c.id, name: c.name, modes: c.modes.map((m) => m.name), variables: allVars.filter((v) => v.variableCollectionId === c.id).length } });
          for (const s of await figma.getLocalPaintStylesAsync()) changes.push({ prop: 'paintStyle', to: { id: s.id, name: s.name, paints: s.paints.map((p) => p.type === 'SOLID' ? col2hex(p.color) + (p.opacity < 1 ? '@' + p.opacity.toFixed(2) : '') : p.type) } });
          for (const s of await figma.getLocalTextStylesAsync()) changes.push({ prop: 'textStyle', to: { id: s.id, name: s.name, font: s.fontName, size: s.fontSize, lineHeight: s.lineHeight, letterSpacing: s.letterSpacing } });
          for (const s of await figma.getLocalEffectStylesAsync()) changes.push({ prop: 'effectStyle', to: { id: s.id, name: s.name, effects: s.effects.map((e) => e.type) } });
          // components: sets with their property definitions; loose components (variants are counted in their set)
          for (const c of figma.root.findAllWithCriteria({ types: ['COMPONENT_SET', 'COMPONENT'] })) {
            if (c.type === 'COMPONENT' && c.parent && c.parent.type === 'COMPONENT_SET') continue;
            const defs = {};
            try {
              const d = c.componentPropertyDefinitions || {};
              for (const k in d) defs[k.split('#')[0]] = d[k].type === 'VARIANT' ? d[k].variantOptions : d[k].type + '=' + JSON.stringify(d[k].defaultValue);
            } catch (e) { /* a component with errors has no definitions */ }
            changes.push({ prop: c.type === 'COMPONENT_SET' ? 'componentSet' : 'component', to: { id: c.id, name: c.name, page: (pageOf(c) || {}).name,
              variants: c.type === 'COMPONENT_SET' ? c.children.length : undefined, props: Object.keys(defs).length ? defs : undefined } });
          }
          const root = o.node ? await figma.getNodeByIdAsync(o.node) : figma.currentPage;
          let styled = 0, bound = 0, total = 0;
          const walk = (n) => {
            total++;
            if (n.fillStyleId || n.strokeStyleId || n.effectStyleId || n.textStyleId) styled++;
            if (n.boundVariables && Object.keys(n.boundVariables).length) bound++;
            if ('children' in n) for (const ch of n.children) walk(ch);
          };
          walk(root);
          changes.push({ prop: 'usage', to: { root: root.id, nodes: total, usingStyles: styled, usingVariables: bound } });
          results.push({ i: i + 1, op: 'libinfo', id: root.id, name: root.name, type: root.type, changes: changes });
          break;
        }

        case 'children': {
          // read-only: direct children of o.node (default: current page) with page-absolute boxes
          const root = o.node ? await figma.getNodeByIdAsync(o.node) : figma.currentPage;
          if (!root || !('children' in root)) throw new Error('node has no children: ' + o.node);
          const changes = root.children.map((c) => {
            const b = c.absoluteBoundingBox || { x: c.x, y: c.y, width: c.width, height: c.height };
            const rb = c.absoluteRenderBounds;
            return { prop: c.id, to: { name: c.name, type: c.type, x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height),
              relX: Math.round(c.x), relY: Math.round(c.y), visible: c.visible, locked: c.locked,
              exports: (c.exportSettings || []).map((e) => e.format + '@' + (e.constraint ? e.constraint.value : 1) + (e.suffix ? ':' + e.suffix : '')),
              kids: 'children' in c ? c.children.length : 0, render: rb ? [Math.round(rb.x), Math.round(rb.y), Math.round(rb.width), Math.round(rb.height)] : null } };
          });
          results.push({ i: i + 1, op: 'children', id: root.id, name: root.name, type: root.type, changes: changes });
          break;
        }

        case 'mode': {
          const node = await resolve(o.node, 'node');
          const col = await getCollection(o.collection, apply, false);
          if (apply) {
            if (!col) throw new Error('no variable collection "' + o.collection + '"');
            const m = col.modes.find((x) => x.name === o.mode);
            if (!m) throw new Error('collection ' + o.collection + ' has no mode ' + o.mode);
            node.setExplicitVariableModeForCollection(col, m.modeId);
            ctx.mutated = true;
          }
          results.push(Object.assign({ i: i + 1, op: 'mode', changes: [{ prop: o.collection, to: o.mode }] }, describe(node)));
          break;
        }

        case 'prop': {
          const node = await resolve(o.node, 'node');
          let key = '(planned)';
          if (apply) {
            if (node.type !== 'COMPONENT' && node.type !== 'COMPONENT_SET') throw new Error('prop needs a COMPONENT or COMPONENT_SET');
            const defs = node.componentPropertyDefinitions || {};
            key = Object.keys(defs).find((k) => k.split('#')[0] === o.name);
            if (!key) key = node.addComponentProperty(o.name, String(o.type || 'TEXT').toUpperCase(), o.value);
            for (const l of o.link || []) {
              const t = await resolve(l.node, 'node');
              t.componentPropertyReferences = Object.assign({}, t.componentPropertyReferences || {}, { [l.field]: key });
            }
            ctx.mutated = true;
          }
          results.push(Object.assign({ i: i + 1, op: 'prop', changes: [{ prop: o.name, to: key }] }, describe(node)));
          break;
        }

        case 'annotate': {
          // { op:'annotate', node, label } -> one Dev Mode annotation (labelMarkdown), replaces existing ones
          const node = await resolve(o.node, 'node');
          const label = o.label == null ? '' : String(o.label);
          if (apply) {
            if (!('annotations' in node)) throw new Error(node.type + ' cannot hold annotations');
            node.annotations = label ? [{ labelMarkdown: label }] : [];
            ctx.mutated = true;
          }
          results.push(Object.assign({ i: i + 1, op: 'annotate', changes: [{ prop: 'annotations', to: label || '(none)' }] }, describe(node)));
          break;
        }

        case 'setprops': {
          // { op:'setprops', node, values, child? } -> child: nested instance inside node (descend path)
          let node = await resolve(o.node, 'node');
          if (apply && o.child != null) node = descend(node, o.child);
          if (apply) {
            if (node.type !== 'INSTANCE') throw new Error('setprops needs an INSTANCE');
            const defs = node.componentProperties || {};
            const vals = {};
            for (const name in (o.values || {})) {
              const k = Object.keys(defs).find((x) => x === name || x.split('#')[0] === name);
              if (!k) throw new Error('instance has no property ' + name + ' (has ' + Object.keys(defs).join(', ') + ')');
              vals[k] = o.values[name];
            }
            node.setProperties(vals);
            ctx.mutated = true;
          }
          results.push(Object.assign({ i: i + 1, op: 'setprops', changes: Object.keys(o.values || {}).map((k) => ({ prop: k, to: o.values[k] })) }, describe(node)));
          break;
        }

        case 'swap': {
          // { op:'swap', node, child?, component | componentKey } -> change an instance's main component.
          // Figma keeps the overrides whose layers still exist in the new component (same names / structure).
          let node = await resolve(o.node, 'node');
          if (o.child != null && !node.__dry) node = descend(node, o.child);
          if (!node.__dry && node.type !== 'INSTANCE') throw new Error('swap needs an INSTANCE, got ' + node.type);
          let comp = null;
          if (o.component != null) {
            comp = await resolve(o.component, 'component');
            if (comp.type === 'COMPONENT_SET') comp = comp.defaultVariant;
            if (!comp.__dry && (!comp || comp.type !== 'COMPONENT')) throw new Error('component must be a component or component set');
          } else if (typeof o.componentKey !== 'string') throw new Error('give "component" (node id) or "componentKey" (library key)');
          let from = '(planned)';
          if (!node.__dry) { const m = await node.getMainComponentAsync(); from = m ? m.name + ' [' + m.id + ']' : '(none)'; }
          if (apply) {
            if (!comp) comp = await figma.importComponentByKeyAsync(o.componentKey);
            node.swapComponent(comp);
            ctx.mutated = true;
          }
          const to = comp ? comp.name + (comp.__dry ? '' : ' [' + comp.id + ']') : 'library ' + o.componentKey;
          results.push(Object.assign({ i: i + 1, op: 'swap', changes: [{ prop: 'mainComponent', from: from, to: to }] }, describe(node)));
          break;
        }

        case 'replace': {
          // { op:'replace', nodes:[ids] | node, component, resize?, keepName? } -> each target becomes an instance of
          // component in its place (same parent, order and position). The targets are deleted. resize: true sizes
          // each instance to its target. Nothing checks that a target looks like the component: preview first.
          const targets = [];
          for (const r of (o.nodes || (o.node != null ? [o.node] : []))) targets.push(await resolve(r, 'node'));
          if (!targets.length) throw new Error('replace needs "nodes" (or "node")');
          let comp = await resolve(o.component, 'component');
          if (comp.type === 'COMPONENT_SET') comp = comp.defaultVariant;
          if (!comp.__dry && comp.type !== 'COMPONENT') throw new Error('component must be a component or component set');
          for (const t of targets) {
            checkRemovable(t);
            if (t === comp || (!t.__dry && !comp.__dry && (t.id === comp.id || ('findOne' in t && t.findOne((n) => n.id === comp.id)))))
              throw new Error('cannot replace ' + t.name + ': it is (or contains) the component itself');
            const changes = [{ prop: 'becomes', to: 'instance of ' + comp.name }];
            const was = describe(t);
            let made = null;
            if (apply) {
              const parent = t.parent;
              const idx = parent.children.indexOf(t);
              made = comp.createInstance();
              ctx.mutated = true; ctx.created.push(made);
              parent.insertChild(idx, made);
              made.x = t.x; made.y = t.y;
              if (o.resize && 'resize' in made) made.resize(Math.max(0.01, t.width), Math.max(0.01, t.height));
              if (o.keepName !== false) made.name = t.name;
              if (o.as) remember({ as: o.as + '_' + (targets.indexOf(t) + 1) }, made);
              changes.push({ prop: 'new id', to: made.id });
              t.remove();
            }
            results.push(Object.assign({ i: i + 1, op: 'replace', changes: changes }, was));
          }
          break;
        }

        case 'duplicate': {
          let src = await resolve(o.node, 'node');
          if (o.child != null && !src.__dry) src = descend(src, o.child);
          checkRemovable(src);
          const parent = o.parent != null ? await resolve(o.parent, 'parent') : null;
          if (parent) checkContainer(parent);
          let node;
          if (!apply) {
            node = planned(src.type, src.name);
          } else {
            node = src.clone();
            ctx.mutated = true; ctx.created.push(node);
            if (parent) insertInto(parent, node, o.index);
            else {
              // Figma's clone() lands on the page: keep the copy next to its source (same section / frame / group),
              // so x / y stay in the source's coordinate space
              const sp = src.parent;
              if (sp && sp.type !== 'PAGE' && typeof sp.insertChild === 'function') insertInto(sp, node, o.index != null ? o.index : sp.children.indexOf(src) + 1);
            }
          }
          // validate props against the real source when previewing
          const changes = await applyProps(apply || src.__dry ? node : src, o.props, apply, ctx);
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'duplicate', changes: changes, note: 'copy of ' + (src.__dry ? 'new layer' : src.id) }, describe(node)));
          break;
        }

        case 'move': {
          let node = await resolve(o.node, 'node');
          if (o.child != null && !node.__dry) node = descend(node, o.child);
          checkRemovable(node);
          // { op:'move', node, parent, index?, parentChild? } -> parentChild: descendant of parent to move into (descend)
          let parent = await resolve(o.parent, 'parent');
          if (o.parentChild != null && (apply || 'findOne' in parent)) parent = descend(parent, o.parentChild);
          checkContainer(parent);
          if (apply) { insertInto(parent, node, o.index); ctx.mutated = true; }
          results.push(Object.assign({ i: i + 1, op: 'move', note: 'into "' + parent.name + '"' + (o.index != null ? ' at ' + o.index : '') }, describe(node)));
          break;
        }

        case 'retext': {
          // { op:'retext', node, find, text, props?, all?, child? } -> change TEXT layers inside node (or its child
          // path, see descend) whose characters equal find
          let root = await resolve(o.node, 'node');
          if (o.child != null && apply) root = descend(root, o.child);
          if (o.find == null || o.text == null) throw new Error('retext needs find and text');
          let hits = [];
          if (!root.__dry) {
            const walk = (n) => { if (n.type === 'TEXT' && n.characters === String(o.find)) hits.push(n); if ('children' in n) for (const c of n.children) walk(c); };
            walk(root);
            if (!hits.length) throw new Error('retext: no text "' + o.find + '" inside ' + root.name);
            if (!o.all) hits = hits.slice(0, 1);
            for (const t of hits) await applyProps(t, Object.assign({ characters: String(o.text) }, o.props || {}), apply, ctx);
          }
          // "as" names the first changed text layer, e.g. to link it to a component property later in the request
          if (o.as != null) remember(o, hits[0] || planned('TEXT', o.find));
          results.push(Object.assign({ i: i + 1, op: 'retext', changes: [{ prop: o.find, to: o.text + (hits.length > 1 ? ' (x' + hits.length + ')' : '') }] }, describe(root)));
          break;
        }

        case 'setin': {
          // { op:'setin', node, name, props, all? } -> set props on descendants of node with this layer name
          const root = await resolve(o.node, 'node');
          let hits = [];
          if (!root.__dry) {
            const walk = (n) => { for (const c of ('children' in n ? n.children : [])) { if (c.name === o.name) hits.push(c); walk(c); } };
            walk(root);
            if (!hits.length) throw new Error('setin: no layer "' + o.name + '" inside ' + root.name);
            if (!o.all) hits = hits.slice(0, 1);
            for (const t of hits) await applyProps(t, o.props || {}, apply, ctx);
          }
          results.push(Object.assign({ i: i + 1, op: 'setin', changes: [{ prop: o.name, to: JSON.stringify(o.props) + (hits.length > 1 ? ' (x' + hits.length + ')' : '') }] }, describe(root)));
          break;
        }

        case 'rescale': {
          // { op:'rescale', node, scale } -> proportional scale of the layer and everything inside (strokes, effects, text)
          const node = await resolve(o.node, 'node');
          const k = Number(o.scale);
          if (!(k > 0)) throw new Error('rescale: scale must be a positive number');
          if (!node.__dry && !('rescale' in node)) throw new Error('rescale does not apply to ' + node.type);
          const from = describe(node);
          if (apply) { node.rescale(k); ctx.mutated = true; }
          results.push(Object.assign({ i: i + 1, op: 'rescale', changes: [{ prop: 'scale', to: k }] }, from));
          break;
        }

        case 'flip': {
          // { op:'flip', node, child?, axis:'x'|'y' } -> mirror the layer around its own centre; it stays in place
          let node = await resolve(o.node, 'node');
          if (o.child != null && !node.__dry) node = descend(node, o.child);
          const axis = String(o.axis || 'x').toLowerCase();
          if (axis !== 'x' && axis !== 'y') throw new Error("flip: axis must be 'x' or 'y'");
          if (!node.__dry && !('relativeTransform' in node)) throw new Error('flip does not apply to ' + node.type);
          const from = describe(node);
          if (apply) {
            const [[a, b, tx], [c, d, ty]] = node.relativeTransform;
            const corners = [[0, 0], [node.width, 0], [0, node.height], [node.width, node.height]]
              .map(([u, v]) => [a * u + b * v + tx, c * u + d * v + ty]);
            const cx = (Math.min(...corners.map((q) => q[0])) + Math.max(...corners.map((q) => q[0]))) / 2;
            const cy = (Math.min(...corners.map((q) => q[1])) + Math.max(...corners.map((q) => q[1]))) / 2;
            node.relativeTransform = axis === 'x'
              ? [[-a, -b, 2 * cx - tx], [c, d, ty]]
              : [[a, b, tx], [-c, -d, 2 * cy - ty]];
            ctx.mutated = true;
          }
          results.push(Object.assign({ i: i + 1, op: 'flip', changes: [{ prop: 'flip', to: axis }] }, from));
          break;
        }

        case 'keyframes': {
          // { op:'keyframes', node, child?, property:'OPACITY', keys:[{ t:1.2, v:0, ease?:'EASE_OUT' }], base? }
          // Replaces that property's whole track. v: number, or {x, y} for *_XY properties.
          // ease (applies from this key to the next): LINEAR, EASE_IN, EASE_OUT, EASE_IN_AND_OUT, EASE_OUT_BACK, or [x1,y1,x2,y2].
          let node = await resolve(o.node, 'node');
          if (o.child != null && !node.__dry) node = descend(node, o.child);
          checkMotion(node);
          const prop = String(o.property || '').toUpperCase();
          if (!prop) throw new Error('keyframes: property is required (e.g. OPACITY, SCALE_XY, ROTATION, TRANSLATION_X)');
          if (!Array.isArray(o.keys) || !o.keys.length) throw new Error('keyframes: keys must be a non-empty list');
          const keyframes = o.keys.map((k, j) => {
            if (typeof k.t !== 'number' || k.t < 0) throw new Error('keyframes: key ' + (j + 1) + ' needs t >= 0 (seconds)');
            return { timelinePosition: k.t, value: toMotionValue(k.v, prop), easing: toEasing(k.ease) };
          }).sort((a, b) => a.timelinePosition - b.timelinePosition);
          const existing = !node.__dry && node.manualKeyframeTracks && node.manualKeyframeTracks[prop];
          const base = o.base != null ? toMotionValue(o.base, prop) : existing ? existing.baseValue : defaultBase(prop);
          if (apply) { journalTrack(ctx, node, prop); node.applyManualKeyframeTrack(trackField(prop), { baseValue: base, keyframes: keyframes }); ctx.motionMutated = true; }
          results.push(Object.assign({ i: i + 1, op: 'keyframes', changes: [{ prop: prop, to: keyframes.length + ' keys, ' + keyframes[0].timelinePosition + '-' + keyframes[keyframes.length - 1].timelinePosition + 's' }] }, describe(node)));
          break;
        }

        case 'untrack': {
          // { op:'untrack', node, child?, property?: 'OPACITY' | ['OPACITY', ...] } -> no property = remove every track
          let node = await resolve(o.node, 'node');
          if (o.child != null && !node.__dry) node = descend(node, o.child);
          checkMotion(node);
          const have = node.__dry ? [] : Object.keys(node.manualKeyframeTracks || {});
          const props = o.property == null ? have : (Array.isArray(o.property) ? o.property : [o.property]).map((s) => String(s).toUpperCase());
          for (const pr of props) if (!node.__dry && have.indexOf(pr) < 0) throw new Error('untrack: "' + node.name + '" has no ' + pr + ' track');
          if (apply) { for (const pr of props) { journalTrack(ctx, node, pr); node.removeManualKeyframeTrack(trackField(pr)); } if (props.length) ctx.motionMutated = true; }
          results.push(Object.assign({ i: i + 1, op: 'untrack', changes: props.map((pr) => ({ prop: pr, to: 'removed' })) }, describe(node)));
          break;
        }

        case 'retime': {
          // { op:'retime', node, child?, by?: seconds, scale?: factor, property?: name | [names], max?: seconds }
          // Shifts (and/or stretches) existing keys; keys pushed past `max` (default: the timeline duration) are dropped.
          let node = await resolve(o.node, 'node');
          if (o.child != null && !node.__dry) node = descend(node, o.child);
          checkMotion(node);
          const by = o.by == null ? 0 : Number(o.by), scale = o.scale == null ? 1 : Number(o.scale);
          if (!isFinite(by) || !(scale > 0)) throw new Error('retime: by must be a number and scale > 0');
          const all = node.__dry ? {} : node.manualKeyframeTracks || {};
          const props = o.property == null ? Object.keys(all) : (Array.isArray(o.property) ? o.property : [o.property]).map((s) => String(s).toUpperCase());
          const max = o.max != null ? Number(o.max) : (!node.__dry && node.timelines && node.timelines[0] ? node.timelines[0].duration : null);
          const changes = [];
          for (const pr of props) {
            if (!all[pr]) { if (!node.__dry) throw new Error('retime: "' + node.name + '" has no ' + pr + ' track'); continue; }
            const t = retimed(all[pr], by, scale, max);
            if (!t.keyframes.length) throw new Error('retime: every ' + pr + ' key would fall outside the timeline');
            if (apply) { journalTrack(ctx, node, pr); node.applyManualKeyframeTrack(trackField(pr), t); ctx.motionMutated = true; }
            changes.push({ prop: pr, from: all[pr].keyframes.map((f) => f.timelinePosition).join(','), to: t.keyframes.map((f) => f.timelinePosition).join(',') });
          }
          results.push(Object.assign({ i: i + 1, op: 'retime', changes: changes }, describe(node)));
          break;
        }

        case 'timeline': {
          // { op:'timeline', node, duration } -> length (seconds) of the node's own timeline (frame or component set)
          const node = await resolve(o.node, 'node');
          const d = Number(o.duration);
          if (!(d > 0)) throw new Error('timeline: duration must be > 0 seconds');
          if (!node.__dry && typeof node.setTimelineDuration !== 'function') throw new Error(node.type + ' has no timeline');
          const tl = node.__dry ? null : (node.timelines || [])[0];
          if (!node.__dry && !tl) throw new Error('timeline: "' + node.name + '" is not on a timeline');
          if (apply) { journalTimeline(ctx, node, tl); node.setTimelineDuration(tl.id, d); ctx.motionMutated = true; }
          results.push(Object.assign({ i: i + 1, op: 'timeline', changes: [{ prop: 'duration', from: tl ? tl.duration : null, to: d }] }, describe(node)));
          break;
        }

        case 'group': {
          if (!Array.isArray(o.nodes) || !o.nodes.length) throw new Error('nodes must be a non-empty list');
          const nodes = [];
          for (const r of o.nodes) { const n = await resolve(r, 'node'); checkRemovable(n); nodes.push(n); }
          let node;
          if (!apply) node = planned('GROUP', o.name || 'Group');
          else {
            const parent = nodes[0].parent;
            node = figma.group(nodes, parent, parent.children.indexOf(nodes[0]));
            ctx.mutated = true;
            if (o.name) node.name = String(o.name);
          }
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'group', note: nodes.length + ' layers' }, describe(node)));
          break;
        }

        case 'delete': {
          // { op:'delete', node, child? } -> child: descendant name or [name, ...] path (descend)
          let node = await resolve(o.node, 'node');
          if (o.child != null && apply) node = descend(node, o.child);
          checkRemovable(node);
          const d = describe(node);
          if (apply) { node.remove(); ctx.mutated = true; }
          results.push(Object.assign({ i: i + 1, op: 'delete' }, d));
          break;
        }

        case 'select': {
          if (!Array.isArray(o.nodes) || !o.nodes.length) throw new Error('nodes must be a non-empty list');
          const nodes = [];
          for (const r of o.nodes) nodes.push(await resolve(r, 'node'));
          if (apply) {
            const page = pageOf(nodes[0]);
            if (nodes.some((n) => pageOf(n) !== page)) throw new Error('all selected layers must be on the same page');
            if (page && page !== figma.currentPage) await figma.setCurrentPageAsync(page);
            figma.currentPage.selection = nodes;
            figma.viewport.scrollAndZoomIntoView(nodes);
          }
          results.push({ i: i + 1, op: 'select', id: nodes.map((n) => describe(n).id).join(','), note: nodes.length + ' layers' });
          break;
        }

        default:
          throw new Error('unknown op ' + JSON.stringify(o.op) + ' (use set, create, instance, duplicate, move, group, delete, select, recolor, component, variants, variables, bind, mode, prop, setprops)');
      }
  }
}

// Ops that understand { child } (a descendant name or path below node)
const CHILD_OPS = ['set', 'swap', 'duplicate', 'move', 'delete', 'keyframes', 'untrack', 'retime', 'retext', 'setin', 'rescale', 'flip', 'children', 'prop', 'setprops', 'recolor'];

// ---------- Group guard ----------
// Figma groups can shift the other children of a group (and of enclosing groups) while an edit
// changes the group's bounds, notably with animated layers inside. Before each applied op we record
// the absolute position of every layer under the outermost group around the op's layers, and after
// it we move back any layer the op did not mean to move.

function outerGroup(node) {
  let top = null, cur = node;
  while (cur && cur.type !== 'PAGE' && cur.type !== 'DOCUMENT') {
    if (cur.type === 'GROUP') top = cur;
    cur = cur.parent;
  }
  return top;
}

async function snapshotGroups(o, resolve, descend) {
  const targets = [];
  const add = async (ref, child) => {
    if (ref == null || ref === '') return;
    try {
      let n = await resolve(ref, 'node');
      if (n && !n.__dry && child != null) n = descend(n, child);
      if (n && !n.__dry) targets.push(n);
    } catch (e) { /* the op itself reports bad references */ }
  };
  await add(o.node, o.child);
  await add(o.parent);
  if (Array.isArray(o.nodes)) for (const r of o.nodes) await add(r);
  const groups = new Set();
  for (const t of targets) {
    const g = outerGroup(t.type === 'GROUP' ? t : t) || (t.parent && outerGroup(t.parent));
    if (g) groups.add(g);
  }
  if (!groups.size) return null;
  const snap = [];
  for (const g of groups) {
    const visit = (n) => {
      if (!('children' in n)) return;
      for (const c of n.children) {
        // A group's position is derived from its children, so it legitimately moves when they do:
        // record only real layers and look inside nested groups.
        if (c.type === 'GROUP') visit(c);
        else snap.push({ node: c, x: c.absoluteTransform[0][2], y: c.absoluteTransform[1][2] });
      }
    };
    visit(g);
  }
  return snap;
}

function restoreGroups(snap, o, refs, target) {
  const meant = new Set();
  const geo = o.props && ['x', 'y', 'width', 'height', 'rotation'].some((k) => k in o.props);
  if (o.op === 'move' || o.op === 'flip' || o.op === 'rescale' || (o.op === 'set' && geo)) {
    // the moved layer itself may change; resolve by id (refs hold "$name" layers)
    const id = typeof o.node === 'string' && o.node[0] === '$' ? refs[o.node.slice(1)] && refs[o.node.slice(1)].id : o.node;
    if (id && o.child == null) meant.add(String(id));
    else meant.add('*child*');
  }
  // x / y the op asked for: the group can shift the target too, after the op set it
  const want = {};
  if (target && !target.removed && o.props && (o.op === 'set' || o.op === 'create' || o.op === 'duplicate' || o.op === 'instance')) {
    for (const k of ['x', 'y']) if (typeof o.props[k] === 'number') want[k] = o.props[k];
  }
  // A moved, rescaled or flipped layer carries its own descendants with it, so their moves are meant too.
  // Without this, moving or rescaling a GROUP inside a group put its children back where they were: the
  // group stayed put and a rescaled glyph slid off-centre in its tile.
  const insideMeant = (n) => {
    for (let p = n.parent; p && p.type !== 'PAGE' && p.type !== 'DOCUMENT'; p = p.parent) {
      if (meant.has(p.id)) return true;
    }
    return false;
  };
  let fixed = 0;
  for (let pass = 0; pass < 4; pass++) {
    let moved = 0;
    for (const k of Object.keys(want)) if (Math.abs(target[k] - want[k]) > 0.01) { target[k] = want[k]; moved++; }
    for (const s of snap) {
      const n = s.node;
      if (n.removed || meant.has(n.id) || insideMeant(n)) continue;
      if (meant.has('*child*') && o.child != null) continue; // can't tell which descendant was meant; leave all
      const dx = n.absoluteTransform[0][2] - s.x, dy = n.absoluteTransform[1][2] - s.y;
      if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) { n.x -= dx; n.y -= dy; moved++; }
    }
    if (!moved) break;
    fixed += moved;
  }
  return fixed;
}

// ============================================================
// Commands
// ============================================================

/**
 * Figma loads pages lazily: pages not yet visited are missing from figma.root.children and
 * figma.root.findAll. Without loading them first, `info` misses pages and searches return
 * false negatives ("not found" when the page simply wasn't loaded).
 */
async function loadAllPages() {
  if (typeof figma.loadAllPagesAsync === 'function') await figma.loadAllPagesAsync();
}

// ============================================================
// Font inventory
// ============================================================

/** Every font family/style used by text under a node (or the whole file), with node counts and installed state. */
async function fontInventory(p) {
  await loadAllPages();
  const root = p.nodeId ? await getNode(p.nodeId) : figma.root;
  if (!root) throw new Error('node not found: ' + p.nodeId);
  const texts = root.type === 'TEXT' ? [root] : root.findAllWithCriteria({ types: ['TEXT'] });
  const avail = new Set((await figma.listAvailableFontsAsync()).map((f) => f.fontName.family + '|' + f.fontName.style));
  const byFont = {};
  for (const t of texts) {
    let segs;
    try { segs = t.getStyledTextSegments(['fontName', 'fontSize']); } catch (e) { segs = []; }
    const seen = new Set();
    for (const s of segs) {
      const k = s.fontName.family + '|' + s.fontName.style;
      const f = byFont[k] || (byFont[k] = { family: s.fontName.family, style: s.fontName.style, nodes: 0, chars: 0, sizes: {}, sample: [] });
      f.chars += s.end - s.start;
      f.sizes[r2(s.fontSize)] = 1;
      if (!seen.has(k)) { seen.add(k); f.nodes++; if (f.sample.length < 3) f.sample.push(t.id); }
    }
  }
  const fonts = Object.keys(byFont).map((k) => {
    const f = byFont[k];
    return { family: f.family, style: f.style, installed: avail.has(k), nodes: f.nodes, chars: f.chars,
      sizes: Object.keys(f.sizes).map(Number).sort((a, b) => a - b), sample: f.sample };
  }).sort((a, b) => b.nodes - a.nodes);
  return { rootId: root.id, rootName: root.name, textCount: texts.length, fonts: fonts };
}

// ============================================================
// Unity exports: component states, sprite atlas, 9-slice
// ============================================================

/** One export per variant of a COMPONENT_SET (or per visible child of a frame), named by its properties. */
async function exportStates(p) {
  await loadAllPages();
  const root = await getNode(p.nodeId);
  if (!root) throw new Error('node not found: ' + p.nodeId);
  if (!('children' in root)) throw new Error(root.type + ' has no children to export as states');
  const isSet = root.type === 'COMPONENT_SET';
  const out = [];
  for (const c of root.children) {
    if (!isSet && c.visible === false && !p.includeHidden) continue;
    const props = isSet ? (c.variantProperties || {}) : null;
    // where: {"Size":"L"} keeps only matching variants
    if (isSet && p.where && Object.keys(p.where).some((k) => props[k] !== p.where[k])) continue;
    const r = await exportOne(c.id, { format: p.format, scale: p.scale, opaque: p.opaque, unclipped: p.unclipped, base: p.base });
    r.props = props || undefined;
    out.push(r);
  }
  if (!out.length) throw new Error('no states to export under ' + root.name);
  return { rootId: root.id, rootName: root.name, isSet: isSet,
    props: isSet ? Object.keys(root.componentPropertyDefinitions || {}).map((k) => k.split('#')[0]) : undefined, states: out };
}

/** Sprite sheet: the frame as one image (exactly its box) plus each visible direct child's rect in design units. */
async function exportAtlas(p) {
  await loadAllPages();
  const root = await getNode(p.nodeId);
  if (!root) throw new Error('node not found: ' + p.nodeId);
  if (!('children' in root)) throw new Error(root.type + ' has no children: the sheet frame\'s direct children are the sprites');
  const box = root.absoluteBoundingBox;
  const sprites = [];
  const names = {};
  for (const c of root.children) {
    if (c.visible === false) continue;
    const b = c.absoluteBoundingBox;
    if (!b) continue;
    names[c.name] = (names[c.name] || 0) + 1;
    sprites.push({ id: c.id, name: c.name, x: b.x - box.x, y: b.y - box.y, w: b.width, h: b.height,
      outside: b.x < box.x - 0.01 || b.y < box.y - 0.01 || b.x + b.width > box.x + box.width + 0.01 || b.y + b.height > box.y + box.height + 0.01 });
  }
  const img = await exportOne(root.id, { format: 'PNG', scale: p.scale, absBounds: true, opaque: p.opaque });
  return { image: img, frame: { w: box.width, h: box.height }, sprites: sprites,
    duplicateNames: Object.keys(names).filter((n) => names[n] > 1) };
}

/**
 * 9-slice: the node as one image (exactly its box) plus its insets in design units. Insets come from
 * p.insets {top,right,bottom,left}, else from a child named "9slice" (a rectangle drawn over the part that
 * stretches; hidden while exporting), else from the corner radius plus stroke.
 */
async function export9(p) {
  await loadAllPages();
  const node = await getNode(p.nodeId);
  if (!node) throw new Error('node not found: ' + p.nodeId);
  const box = node.absoluteBoundingBox;
  let insets = p.insets || null, source = 'given';
  let marker = null;
  if (!insets && 'children' in node) {
    marker = node.findOne((n) => n.name.toLowerCase() === '9slice');
    if (marker) {
      const m = marker.absoluteBoundingBox;
      insets = { top: m.y - box.y, left: m.x - box.x, right: box.x + box.width - (m.x + m.width), bottom: box.y + box.height - (m.y + m.height) };
      source = 'child "9slice"';
    }
  }
  if (!insets) {
    const rad = 'topLeftRadius' in node ? [node.topLeftRadius, node.topRightRadius, node.bottomRightRadius, node.bottomLeftRadius] : [0, 0, 0, 0];
    const sw = 'strokeWeight' in node && typeof node.strokeWeight === 'number' && Array.isArray(node.strokes) && node.strokes.length ? node.strokeWeight : 0;
    if (!rad.some((v) => v > 0) && !sw) throw new Error('9-slice: no insets. Pass --insets top,right,bottom,left, or add a child named "9slice" over the stretchable middle');
    insets = { top: Math.max(rad[0], rad[1]) + sw, right: Math.max(rad[1], rad[2]) + sw, bottom: Math.max(rad[2], rad[3]) + sw, left: Math.max(rad[0], rad[3]) + sw };
    source = 'corner radius' + (sw ? ' + stroke' : '');
  }
  for (const k of ['top', 'right', 'bottom', 'left']) {
    if (!(insets[k] >= -0.01)) throw new Error('9-slice: inset ' + k + ' is ' + insets[k] + ' (the "9slice" child must sit inside the node)');
    insets[k] = Math.max(0, insets[k]);
  }
  if (insets.left + insets.right > box.width + 0.01 || insets.top + insets.bottom > box.height + 0.01)
    throw new Error('9-slice: insets are larger than the node (' + box.width + 'x' + box.height + ')');
  const wasVisible = marker ? marker.visible : null;
  if (marker) marker.visible = false;
  try {
    const img = await exportOne(node.id, { format: 'PNG', scale: p.scale, absBounds: true, opaque: p.opaque });
    return { image: img, design: { w: box.width, h: box.height }, insets: insets, source: source };
  } finally { if (marker) marker.visible = wasVisible; }
}

// ============================================================
// Design-system lint (read-only)
// ============================================================

function luminance(c) {
  const f = (v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

/**
 * What is painted right behind a node: the nearest layer drawn before it (an earlier sibling, or one inside
 * an earlier sibling, at any ancestor level) that overlaps its box, else the nearest ancestor with a fill.
 * Returns {color, from} when that layer is one opaque solid fill covering the whole box, {unknown, from}
 * when it is something else (gradient, image, translucent, partial cover), or null when nothing is behind it.
 */
function backdropOf(node) {
  const box = node.absoluteBoundingBox;
  if (!box) return null;
  const overlaps = (b) => b && b.x < box.x + box.width && b.x + b.width > box.x && b.y < box.y + box.height && b.y + b.height > box.y;
  const covers = (b) => b && b.x <= box.x + 0.5 && b.y <= box.y + 0.5 && b.x + b.width >= box.x + box.width - 0.5 && b.y + b.height >= box.y + box.height - 0.5;
  const verdict = (n) => {
    const vis = n.fills.filter((f) => f.visible !== false);
    const top = vis[vis.length - 1];
    const solid = top.type === 'SOLID' && (top.opacity === undefined || top.opacity >= 0.99) && (n.opacity === undefined || n.opacity >= 0.99);
    return solid && covers(n.absoluteBoundingBox) ? { color: top.color, from: n } : { unknown: true, from: n };
  };
  const painted = (n) => 'fills' in n && Array.isArray(n.fills) && n.fills.some((f) => f.visible !== false);
  // topmost painted layer inside n (n included) that overlaps the box
  const topmost = (n) => {
    if (n.visible === false || !overlaps(n.absoluteBoundingBox)) return null;
    if ('children' in n) for (let i = n.children.length - 1; i >= 0; i--) { const hit = topmost(n.children[i]); if (hit) return hit; }
    return painted(n) ? n : null;
  };
  let cur = node;
  while (cur.parent && cur.parent.type !== 'PAGE' && cur.parent.type !== 'DOCUMENT') {
    const parent = cur.parent;
    const sibs = parent.children;
    for (let i = sibs.indexOf(cur) - 1; i >= 0; i--) { const hit = topmost(sibs[i]); if (hit) return verdict(hit); }
    if (painted(parent)) return verdict(parent);
    cur = parent;
  }
  return null;
}

async function lint(p) {
  await loadAllPages();
  const root = await getNode(p.nodeId);
  if (!root) throw new Error('node not found: ' + p.nodeId);
  const paintStyles = {}, colorVars = {};
  for (const s of await figma.getLocalPaintStylesAsync()) {
    const ps = s.paints.filter((x) => x.visible !== false);
    if (ps.length === 1 && ps[0].type === 'SOLID' && (ps[0].opacity === undefined || ps[0].opacity >= 0.99)) (paintStyles[toHex(ps[0].color)] = paintStyles[toHex(ps[0].color)] || []).push(s.name);
  }
  for (const v of await figma.variables.getLocalVariablesAsync('COLOR')) {
    for (const m in v.valuesByMode) {
      const val = v.valuesByMode[m];
      if (val && typeof val === 'object' && 'r' in val && (val.a === undefined || val.a >= 0.99)) {
        const k = toHex(val);
        colorVars[k] = colorVars[k] || [];
        if (colorVars[k].indexOf(v.name) < 0) colorVars[k].push(v.name);
      }
    }
  }
  const literal = {};
  const issues = [];
  let visited = 0;
  const add = (code, n, msg, level) => issues.push({ code: code, level: level || 'warn', id: n.id, name: n.name, msg: msg });
  // inInstance: layers inside an instance take paints and styles from their main component, so only
  // missing fonts and contrast are reported there
  const visit = (n, inInstance) => {
    visited++;
    if (!p.includeHidden && n !== root && n.visible === false) return;
    if (!inInstance) {
      // an instance's own paints come from its main component too
      for (const prop of n.type === 'INSTANCE' ? [] : ['fills', 'strokes']) {
        if (!(prop in n) || !Array.isArray(n[prop])) continue;
        if (prop === 'fills' ? n.fillStyleId : n.strokeStyleId) continue;
        for (const f of n[prop]) {
          if (f.visible === false || f.type !== 'SOLID') continue;
          if (f.boundVariables && f.boundVariables.color) continue;
          const k = toHex(f.color);
          const e = literal[k] || (literal[k] = { count: 0, sample: [] });
          e.count++;
          if (e.sample.length < 4) e.sample.push(n.id);
        }
      }
      if (n.type === 'TEXT' && n.textStyleId === figma.mixed) add('MIXED_TEXT_STYLE', n, 'only part of the text uses a text style');
      else if (n.type === 'TEXT' && !n.textStyleId) add('NO_TEXT_STYLE', n, 'text has no text style');
      if (n.detachedInfo) add('DETACHED', n, 'detached from a component (' + (n.detachedInfo.componentKey || n.detachedInfo.componentId || '?') + ')', 'info');
    }
    if (n.type === 'TEXT') {
      if (n.hasMissingFont) add('MISSING_FONT', n, 'font not installed: ' + (isMixed(n.fontName) ? 'mixed' : n.fontName.family + ' ' + n.fontName.style), 'error');
      const fills = Array.isArray(n.fills) ? n.fills.filter((f) => f.visible !== false) : [];
      const tf = fills[0];
      if (p.contrast !== false && fills.length === 1 && tf.type === 'SOLID') {
        const bd = backdropOf(n);
        if (bd && !bd.unknown) {
          const a = luminance(tf.color), b = luminance(bd.color);
          const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          const size = isMixed(n.fontSize) ? n.getRangeFontSize(0, 1) : n.fontSize;
          const w = styleToWeight(isMixed(n.fontName) ? n.getRangeFontName(0, 1).style : n.fontName.style) || 400;
          const need = size >= 24 || (size >= 18.66 && w >= 700) ? 3 : 4.5;
          const outlined = (Array.isArray(n.strokes) && n.strokes.some((s) => s.visible !== false))
            || (n.effects || []).some((e) => e.visible !== false && e.type === 'DROP_SHADOW');
          if (ratio < need) add('LOW_CONTRAST', n, 'contrast ' + ratio.toFixed(2) + ':1 (needs ' + need + ') on "' + bd.from.name + '" ' + toHex(bd.color)
            + (outlined ? '; has a stroke or shadow, which may make it readable' : ''), outlined ? 'info' : 'warn');
        }
      }
    }
    if ('children' in n) for (const c of n.children) visit(c, inInstance || n.type === 'INSTANCE');
  };
  visit(root, root.type === 'INSTANCE');
  const colors = Object.keys(literal).map((k) => ({ hex: k, count: literal[k].count, sample: literal[k].sample,
    paintStyles: paintStyles[k], variables: colorVars[k] })).sort((a, b) => b.count - a.count);
  return { rootId: root.id, rootName: root.name, visited: visited, literalColors: colors, issues: issues };
}

// ============================================================
// Raw Plugin API code (escape hatch)
// ============================================================

function plain(v, d) {
  if (v === figma.mixed) return '(mixed)';
  if (typeof v === 'function') return undefined;
  if (v == null || typeof v !== 'object') return v;
  if (d > 6) return '(deep)';
  if (v instanceof Uint8Array) return '<' + v.length + ' bytes>';
  if (Array.isArray(v)) return v.slice(0, 500).map((x) => plain(x, d + 1));
  if (typeof v.id === 'string' && typeof v.type === 'string' && 'parent' in v) return { id: v.id, name: v.name, type: v.type }; // a node
  const o = {};
  for (const k of Object.keys(v)) o[k] = plain(v[k], d + 1);
  return o;
}

/** Runs p.code as the body of an async function(figma, getNode, log). One undo step; a throw undoes what it changed. */
async function runCode(p) {
  if (typeof p.code !== 'string' || !p.code.trim()) throw new Error('run needs code');
  await loadAllPages();
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction('figma', 'getNode', 'log', p.code);
  const logs = [];
  const log = (...a) => { if (logs.length < 200) logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(plain(x, 0)))).join(' ')); };
  let changed = 0;
  const onChange = (e) => { changed += e.documentChanges.length; };
  figma.on('documentchange', onChange);
  // documentchange events arrive asynchronously, after the code returns: wait for them before counting,
  // or a failed run that changed the file would look like it changed nothing and not be undone
  const settle = () => new Promise((r) => setTimeout(r, 100));
  if (typeof figma.commitUndo === 'function') figma.commitUndo();
  try {
    const value = await fn(figma, getNode, log);
    await settle();
    if (typeof figma.commitUndo === 'function') figma.commitUndo();
    return { value: plain(value, 0), logs: logs, changes: changed };
  } catch (e) {
    await settle();
    // No figma.triggerUndo(): it reverts more than this call (see the edit command). Say what is left instead.
    const note = changed ? ' (' + changed + ' change(s) made before the error were kept; check the file)' : ' (the file was not changed)';
    throw new Error(String((e && e.message) || e) + note + (logs.length ? '\nlog:\n' + logs.join('\n') : ''));
  } finally {
    figma.off('documentchange', onChange);
  }
}

// ============================================================
// Checkpoints: a copy of a subtree on a "Bridge checkpoints" page
// ============================================================

const CP_PAGE = 'Bridge checkpoints';

async function checkpoint(p) {
  await loadAllPages();
  let page = figma.root.children.find((pg) => pg.name === CP_PAGE) || null;
  const saved = () => (page ? page.children.filter((n) => n.getPluginData('checkpoint')) : [])
    .map((n) => ({ copy: n, data: JSON.parse(n.getPluginData('checkpoint')) }));
  if (p.action === 'list') return { checkpoints: saved().map((s) => Object.assign({ copyId: s.copy.id, type: s.copy.type }, s.data)) };
  if (figma.editorType === 'dev') throw new Error('Dev Mode is read-only. Open the file in Design mode.');
  if (!p.label || !/^[\w.-]+$/.test(p.label)) throw new Error('checkpoint needs --name made of letters, digits, _ . -');
  const existing = saved().find((s) => s.data.label === p.label) || null;

  if (p.action === 'save') {
    const node = await getNode(p.nodeId);
    if (!node) throw new Error('node not found: ' + p.nodeId);
    if (node.type === 'PAGE' || node.type === 'DOCUMENT') throw new Error('checkpoint a layer, not a page');
    if (node.type === 'COMPONENT' || node.type === 'COMPONENT_SET' || ('findOne' in node && node.findOne((n) => n.type === 'COMPONENT' || n.type === 'COMPONENT_SET')))
      throw new Error('cannot checkpoint a component (or a frame holding one): its copy would be a new component, and restoring it would cut every instance off. Checkpoint the screens that use it instead');
    if (existing && !p.overwrite) throw new Error('checkpoint "' + p.label + '" exists; pass --overwrite');
    if (typeof figma.commitUndo === 'function') figma.commitUndo();
    if (existing) existing.copy.remove();
    if (!page) { page = figma.createPage(); page.name = CP_PAGE; }
    const parent = node.parent;
    const copy = node.clone();
    const bottom = page.children.reduce((m, n) => Math.max(m, n.y + n.height), -200);
    page.appendChild(copy);
    copy.x = 0; copy.y = bottom + 200;
    copy.name = '[' + p.label + '] ' + node.name;
    copy.setPluginData('checkpoint', JSON.stringify({ label: p.label, nodeId: node.id, name: node.name, parentId: parent.id,
      index: parent.children.indexOf(node), x: node.x, y: node.y, page: (pageOf(node) || {}).name, savedAt: new Date().toISOString() }));
    if (typeof figma.commitUndo === 'function') figma.commitUndo();
    return { saved: p.label, copyId: copy.id, nodeId: node.id, name: node.name };
  }

  if (!existing) throw new Error('no checkpoint "' + p.label + '" (see: checkpoint list)');

  if (p.action === 'restore') {
    const d = existing.data;
    const current = await getNode(d.nodeId);
    const parent = current ? current.parent : await getNode(d.parentId);
    if (!parent) throw new Error('the original layer and its parent are both gone; copy it from the "' + CP_PAGE + '" page by hand');
    const index = current ? parent.children.indexOf(current) : Math.min(d.index, parent.children.length);
    const plan = { restore: p.label, replaces: current ? { id: current.id, name: current.name } : null, into: { id: parent.id, name: parent.name }, index: index };
    if (!p.apply) return Object.assign(plan, { applied: false });
    if (typeof figma.commitUndo === 'function') figma.commitUndo();
    const fresh = existing.copy.clone();
    parent.insertChild(index, fresh);
    fresh.x = d.x; fresh.y = d.y;
    fresh.name = d.name;
    fresh.setPluginData('checkpoint', '');
    if (current) current.remove();
    if (typeof figma.commitUndo === 'function') figma.commitUndo();
    // later restores of this checkpoint replace the restored layer, which has a new id
    d.nodeId = fresh.id;
    existing.copy.setPluginData('checkpoint', JSON.stringify(d));
    return Object.assign(plan, { applied: true, newId: fresh.id });
  }

  if (p.action === 'delete') {
    existing.copy.remove();
    if (page && !page.children.length && figma.root.children.length > 1) {
      if (figma.currentPage === page) await figma.setCurrentPageAsync(figma.root.children.find((pg) => pg !== page));
      page.remove();
    }
    return { deleted: p.label };
  }
  throw new Error('checkpoint action must be save, list, restore or delete');
}

async function handle(cmd, p) {
  switch (cmd) {
    case 'document_info':
      await loadAllPages();
      return {
        name: figma.root.name,
        fileKey: readFileKey(),
        currentPage: { id: figma.currentPage.id, name: figma.currentPage.name },
        pages: figma.root.children.map((pg) => ({ id: pg.id, name: pg.name })),
      };

    case 'panel': {
      if (p.action === 'show') figma.ui.show();
      else if (p.action === 'hide') hidePanel();
      else if (p.action === 'stop') {
        // reply first, then close (closing ends the connection)
        setTimeout(() => figma.closePlugin('Figma Local Bridge stopped'), 200);
      } else throw new Error('panel action must be show, hide or stop');
      return { action: p.action };
    }

    /** Read-only: reports any animation / motion / keyframe / transition properties under a node. */
    case 'motion_probe': {
      await loadAllPages();
      const root = await getNode(p.nodeId);
      if (!root) throw new Error('node not found: ' + p.nodeId);
      const re = /anim|motion|keyframe|timeline|transition|reaction/i;
      const keysOf = (n) => {
        const ks = new Set();
        let o = n;
        while (o && o !== Object.prototype) {
          for (const k of Object.getOwnPropertyNames(o)) if (re.test(k)) ks.add(k);
          o = Object.getPrototypeOf(o);
        }
        return Array.from(ks);
      };
      const safe = (v, d) => {
        if (v === figma.mixed) return '(mixed)';
        if (typeof v === 'function') return '(fn)';
        if (v == null || typeof v !== 'object') return v;
        if (d > 8) return '(deep)';
        if (Array.isArray(v)) return v.map((x) => safe(x, d + 1));
        const o = {};
        for (const k of Object.keys(v)) o[k] = safe(v[k], d + 1);
        return o;
      };
      const out = [];
      const visit = (n, depth) => {
        const rec = { id: n.id, name: n.name, type: n.type, depth: depth };
        let any = false;
        for (const k of keysOf(n)) {
          try {
            const v = n[k];
            if (typeof v === 'function') { if (depth === 0) rec[k] = '(fn)'; continue; }
            const sv = safe(v, 0);
            if (sv == null || (Array.isArray(sv) && !sv.length)) continue;
            rec[k] = sv;
            any = true;
          } catch (e) { rec[k] = '(error: ' + ((e && e.message) || e) + ')'; }
        }
        if (any || depth === 0) out.push(rec);
        if ('children' in n) for (const c of n.children) visit(c, depth + 1);
      };
      visit(root, 0);
      return { nodes: out };
    }

    /** Read-only: compact keyframe tracks (t / v / ease per key) of a node and its animated descendants. */
    case 'tracks': {
      await loadAllPages();
      const root = await getNode(p.nodeId);
      if (!root) throw new Error('node not found: ' + p.nodeId);
      const out = [];
      const visit = (n) => {
        const t = typeof n.applyManualKeyframeTrack === 'function' ? tracksOf(n) : {};
        if (Object.keys(t).length) out.push({ id: n.id, name: n.name, type: n.type, tracks: t });
        if (p.deep !== false && 'children' in n) for (const c of n.children) visit(c);
      };
      visit(root);
      return { rootId: root.id, rootName: root.name, timelines: root.timelines || [], count: out.length, nodes: out };
    }

    case 'selection':
      return figma.currentPage.selection.map((n) =>
        walk(n, null, 0, p.depth == null ? 2 : p.depth, []));

    /** Main command: returns the flat node tree */
    case 'node_tree': {
      if (p.nodeId) await loadAllPages();
      const node = p.nodeId ? await getNode(p.nodeId) : figma.currentPage;
      if (!node) throw new Error('node not found: ' + p.nodeId);
      const maxDepth = p.depth == null ? Infinity : p.depth;
      const nodes = walk(node, null, 0, maxDepth, []);
      return {
        fileKey: figma.fileKey || undefined,
        rootId: node.id,
        rootName: node.name,
        dumpedAt: new Date().toISOString(),
        via: 'plugin-bridge',
        count: nodes.length,
        nodes: nodes,
      };
    }

    case 'find_nodes': {
      // regex: name and text are case-insensitive regular expressions instead of substrings
      let rxName = null, rxText = null;
      try {
        if (p.regex && p.name) rxName = new RegExp(String(p.name), 'i');
        if (p.regex && p.text) rxText = new RegExp(String(p.text), 'i');
      } catch (e) { throw new Error('bad regex: ' + e.message); }
      const name = p.name && String(p.name).toLowerCase();
      if (p.allPages || p.nodeId) await loadAllPages();
      const scope = p.nodeId ? await getNode(p.nodeId) : p.allPages ? figma.root : figma.currentPage;
      if (!scope || !('findAll' in scope)) throw new Error('cannot search inside ' + p.nodeId);
      const matches = scope.findAll((n) => {
        if (p.type && n.type !== p.type) return false;
        if (p.visibleOnly && hiddenChain(n).length) return false;
        if (name && (rxName ? !rxName.test(n.name) : n.name.toLowerCase().indexOf(name) < 0)) return false;
        if (p.text && !(n.type === 'TEXT' && (rxText ? rxText.test(n.characters) : String(n.characters).indexOf(p.text) >= 0))) return false;
        return true;
      });
      return {
        total: matches.length,
        nodes: matches.slice(0, p.limit || 50).map((n) => {
          const rec = extract(n, null);
          // When searching, the first question is "where is it?", so add the ancestor path
          const chain = [];
          let cur = n.parent;
          while (cur && cur.type !== 'PAGE' && cur.type !== 'DOCUMENT') { chain.unshift(cur.name); cur = cur.parent; }
          rec.path = chain.join('/');
          return rec;
        }),
      };
    }

    case 'export_node':
      return await exportOne(p.nodeId, p);

    case 'audit_text':
      return await auditText(p.nodeId, { includeHidden: !!p.includeHidden, grow: p.grow });

    case 'fonts': return await fontInventory(p);
    case 'export_states': return await exportStates(p);
    case 'export_atlas': return await exportAtlas(p);
    case 'export_9slice': return await export9(p);
    case 'lint': return await lint(p);
    case 'run': return await runCode(p);
    case 'checkpoint': return await checkpoint(p);

    /** Batch export: many nodes in one round trip, instead of one WebSocket call per image */
    case 'export_nodes': {
      const items = p.nodes || [];
      if (!items.length) throw new Error('export_nodes requires params.nodes = [{nodeId, scale?, format?, out?}]');
      const results = [];
      for (const it of items) {
        const spec = typeof it === 'string' ? { nodeId: it } : it;
        try {
          const r = await exportOne(spec.nodeId, {
            format: spec.format || p.format,
            scale: spec.scale || p.scale,
            forceVisible: spec.forceVisible !== undefined ? spec.forceVisible : p.forceVisible,
            time: spec.time !== undefined ? spec.time : p.time,
            opaque: spec.opaque !== undefined ? spec.opaque : p.opaque,
            unclipped: spec.unclipped !== undefined ? spec.unclipped : p.unclipped,
            base: spec.base !== undefined ? spec.base : p.base,
          });
          r.out = spec.out;
          results.push(r);
        } catch (e) {
          results.push({ nodeId: spec.nodeId, out: spec.out, error: String((e && e.message) || e) });
        }
      }
      return { count: results.length, results: results };
    }

    /**
     * Edit: always validates the whole request first (nothing changes). With apply: true it then
     * applies everything as one undo step. If something still fails half-way, the partial change
     * is undone so the file is never left half-edited.
     */
    case 'edit': {
      const ops = Array.isArray(p.ops) ? p.ops : p.ops ? [p.ops] : [];
      if (!ops.length) throw new Error('edit requires params.ops = [{ op, ... }]');
      if (ops.length > 1000) throw new Error('too many operations in one request (max 1000)');
      await loadAllPages();
      const preview = await runOps(ops, false, { mutated: false, created: [] });
      if (!p.apply) return { applied: false, results: preview };

      const ctx = { mutated: false, motionMutated: false, motion: [], created: [], done: 0 };
      if (typeof figma.commitUndo === 'function') figma.commitUndo(); // checkpoint before our changes
      try {
        const results = await runOps(ops, true, ctx);
        if (typeof figma.commitUndo === 'function') figma.commitUndo(); // our changes = one undo step
        // Keyframe edits are not in Figma's undo history: Cmd+Z does not revert them
        return { applied: true, results: results, undoable: !ctx.motionMutated };
      } catch (e) {
        const notes = [];
        if (ctx.motionMutated) {
          const failed = restoreMotion(ctx);
          notes.push(failed ? failed + ' keyframe change(s) could not be restored; check the file' : 'keyframe changes restored');
        }
        // No figma.triggerUndo(): in Figma it reverts more than this request (earlier, finished requests
        // too; commitUndo() does not hold a boundary). Roll back precisely what can be: layers this
        // request created are deleted. Other changes stay, and the message says which operations made them.
        if (ctx.mutated) {
          let removed = 0;
          for (const n of ctx.created.slice().reverse()) { try { if (!n.removed) { n.remove(); removed++; } } catch (_) { /* already gone */ } }
          if (removed) notes.push(removed + ' layer(s) this request created were deleted');
          if (ctx.done) notes.push('operations 1-' + ctx.done + ' ran before it; their changes to existing layers were kept, check them in the file (Cmd+Z may revert more than this request)');
          else if (!removed) notes.push('the failing operation may have changed the file before it failed; check it');
        }
        throw new Error(String((e && e.message) || e) + (notes.length ? ' (' + notes.join('; ') + ')' : ''));
      }
    }

    default:
      throw new Error('unknown cmd: ' + cmd);
  }
}
