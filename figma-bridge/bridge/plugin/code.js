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
  }

  // Render bounds: the area actually painted, including effects such as shadows.
  // One of the most useful fields here: it gives the exact ink bounds of text, so there is
  // no need to estimate them from the text box.
  const rb = 'absoluteRenderBounds' in node ? node.absoluteRenderBounds : null;
  if (rb && box && (r2(rb.width) !== r2(box.width) || r2(rb.height) !== r2(box.height))) {
    rec.renderBounds = { dx: r2(rb.x - box.x), dy: r2(rb.y - box.y), w: r2(rb.width), h: r2(rb.height) };
  }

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
  const nextBox = ('absoluteBoundingBox' in node && node.absoluteBoundingBox) || parentBox;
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

/**
 * If a node (or any ancestor) is hidden, exportAsync renders a blank 1x1 image.
 * So: make the whole hidden ancestor chain visible -> export -> hide it again.
 * Dev Mode is read-only and cannot change visibility, so there we raise an error asking for
 * a file with edit access instead of returning a blank image.
 */
async function exportOne(nodeId, opts) {
  const node = await getNode(nodeId);
  if (!node) throw new Error('node not found: ' + nodeId);
  if (typeof node.exportAsync !== 'function') throw new Error('node not exportable: ' + nodeId + ' (' + node.type + ')');

  const format = String(opts.format || 'PNG').toUpperCase();
  const settings = format === 'SVG'
    ? { format: 'SVG' }
    : { format: format, constraint: { type: 'SCALE', value: opts.scale || 1 } };

  const toggled = [];
  if (opts.forceVisible !== false) {
    const hidden = hiddenChain(node);
    if (hidden.length && figma.editorType === 'dev') {
      throw new Error('Dev Mode is read-only: cannot temporarily show hidden node ' + nodeId + ' (hidden layers: '
        + hidden.map((n) => n.name).join(' / ') + '); the export would be blank. Use a file you can edit.');
    }
    for (const n of hidden) { n.visible = true; toggled.push(n); }
  }
  try {
    const bytes = await node.exportAsync(settings);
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
      base64: figma.base64Encode(bytes),
    };
  } finally {
    for (const n of toggled) n.visible = false;
  }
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
// A node is an id ("12:34") or "$name" for a node created earlier in the same request with `as`.

const TEXT_PROPS = new Set([
  'characters', 'fontSize', 'fontName', 'fontFamily', 'fontStyle', 'textAlignHorizontal', 'textAlignVertical',
  'textAutoResize', 'lineHeight', 'letterSpacing', 'textCase', 'textDecoration', 'paragraphSpacing',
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
  'textDecoration', 'paragraphSpacing',
]);

const SPECIAL_PROPS = new Set([
  'fills', 'strokes', 'effects', 'lineHeight', 'letterSpacing', 'padding', 'width', 'height',
  'fontName', 'fontFamily', 'fontStyle',
]);

const CREATORS = {
  FRAME: () => figma.createFrame(),
  RECTANGLE: () => figma.createRectangle(),
  ELLIPSE: () => figma.createEllipse(),
  TEXT: () => figma.createText(),
  LINE: () => figma.createLine(),
  POLYGON: () => figma.createPolygon(),
  STAR: () => figma.createStar(),
  COMPONENT: () => figma.createComponent(),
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
      return {
        type: e.type,
        color: { r: c.color.r, g: c.color.g, b: c.color.b, a: e.opacity !== undefined ? e.opacity : c.alpha },
        offset: e.offset || { x: 0, y: 4 },
        radius: e.radius !== undefined ? e.radius : 4,
        spread: e.spread || 0,
        visible: e.visible !== false,
        blendMode: e.blendMode || 'NORMAL',
      };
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
    if (typeof node.resize !== 'function') throw new Error(k + ' cannot be set on ' + type);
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

function currentValue(node, k) {
  try {
    if (k === 'fills' || k === 'strokes') return summarizeFills(node[k]) || [];
    if (k === 'effects') return (node.effects || []).map((e) => e.type);
    if (k === 'padding') return [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft];
    if (k === 'fontName') return currentFont(node);
    if (k === 'fontFamily') return currentFont(node).family;
    if (k === 'fontStyle') return currentFont(node).style;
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
    if (k === 'width') node.resize(v, node.height);
    else if (k === 'height') node.resize(node.width, v);
    else if (k === 'padding') {
      node.paddingTop = v[0]; node.paddingRight = v[1]; node.paddingBottom = v[2]; node.paddingLeft = v[3];
    } else node[k] = v;
    ctx.mutated = true;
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
    if (['FRAME', 'COMPONENT'].indexOf(parent.type) < 0) throw new Error(parent.type + ' cannot contain layers');
    return;
  }
  if (typeof parent.appendChild !== 'function') throw new Error(parent.type + ' "' + parent.name + '" cannot contain layers');
}

function checkRemovable(node) {
  if (node.type === 'PAGE' || node.type === 'DOCUMENT') throw new Error('pages and the document cannot be moved or deleted here');
}

const describe = (n) => ({ id: n.__dry ? '(new)' : n.id, name: n.name, type: n.type });

async function runOps(ops, apply, ctx) {
  if (figma.editorType === 'dev') throw new Error('Dev Mode is read-only. Open the file in Design mode to edit.');
  const refs = {};
  const results = [];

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
  const remember = (o, node) => {
    if (o.as == null) return;
    if (typeof o.as !== 'string' || !/^\w+$/.test(o.as)) throw new Error('"as" must be a simple name like "card"');
    if (refs[o.as]) throw new Error('"as" name used twice: ' + o.as);
    refs[o.as] = node;
  };
  const planned = (type, name) => ({ __dry: true, type: type, name: name || type });

  for (let i = 0; i < ops.length; i++) {
    const o = ops[i] || {};
    try {
      switch (o.op) {
        case 'set': {
          const node = await resolve(o.node, 'node');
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
            ctx.mutated = true;
            insertInto(parent, node, o.index);
            if (type === 'TEXT') { await figma.loadFontAsync(DEFAULT_FONT); node.fontName = DEFAULT_FONT; }
          }
          const changes = await applyProps(node, o.props, apply, ctx);
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'create', changes: changes, note: 'in "' + parent.name + '"' }, describe(node)));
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
            ctx.mutated = true;
            insertInto(parent, node, o.index);
          }
          const changes = await applyProps(node, o.props, apply, ctx);
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'instance', changes: changes, note: 'in "' + parent.name + '"' }, describe(node)));
          break;
        }

        case 'duplicate': {
          const src = await resolve(o.node, 'node');
          checkRemovable(src);
          const parent = o.parent != null ? await resolve(o.parent, 'parent') : null;
          if (parent) checkContainer(parent);
          let node;
          if (!apply) {
            node = planned(src.type, src.name);
          } else {
            node = src.clone();
            ctx.mutated = true;
            if (parent) insertInto(parent, node, o.index);
          }
          // validate props against the real source when previewing
          const changes = await applyProps(apply || src.__dry ? node : src, o.props, apply, ctx);
          remember(o, node);
          results.push(Object.assign({ i: i + 1, op: 'duplicate', changes: changes, note: 'copy of ' + (src.__dry ? 'new layer' : src.id) }, describe(node)));
          break;
        }

        case 'move': {
          const node = await resolve(o.node, 'node');
          checkRemovable(node);
          const parent = await resolve(o.parent, 'parent');
          checkContainer(parent);
          if (apply) { insertInto(parent, node, o.index); ctx.mutated = true; }
          results.push(Object.assign({ i: i + 1, op: 'move', note: 'into "' + parent.name + '"' + (o.index != null ? ' at ' + o.index : '') }, describe(node)));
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
          const node = await resolve(o.node, 'node');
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
          throw new Error('unknown op ' + JSON.stringify(o.op) + ' (use set, create, instance, duplicate, move, group, delete, select)');
      }
    } catch (e) {
      throw new Error('operation #' + (i + 1) + ' (' + o.op + '): ' + String((e && e.message) || e));
    }
  }
  return results;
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
      const name = p.name && String(p.name).toLowerCase();
      if (p.allPages) await loadAllPages();
      const scope = p.allPages ? figma.root : figma.currentPage;
      const matches = scope.findAll((n) => {
        if (p.type && n.type !== p.type) return false;
        if (name && n.name.toLowerCase().indexOf(name) < 0) return false;
        if (p.text && !(n.type === 'TEXT' && String(n.characters).indexOf(p.text) >= 0)) return false;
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
      const preview = await runOps(ops, false, { mutated: false });
      if (!p.apply) return { applied: false, results: preview };

      const ctx = { mutated: false };
      if (typeof figma.commitUndo === 'function') figma.commitUndo(); // checkpoint before our changes
      try {
        const results = await runOps(ops, true, ctx);
        if (typeof figma.commitUndo === 'function') figma.commitUndo(); // our changes = one undo step
        return { applied: true, results: results };
      } catch (e) {
        let undone = false;
        if (ctx.mutated && typeof figma.triggerUndo === 'function') { figma.triggerUndo(); undone = true; }
        throw new Error(String((e && e.message) || e)
          + (undone ? ' (the partial changes were undone)' : ctx.mutated ? ' (some changes may have been applied; check the file)' : ''));
      }
    }

    default:
      throw new Error('unknown cmd: ' + cmd);
  }
}
