/**
 * Pure Canvas 2D force-directed graph renderer for Local & Global Graph views.
 * Zero external dependencies. Supports pan, zoom, node dragging, hover focus,
 * click-to-open, degree sizing, orphan/tag/search filters, hop depth, and
 * prefers-reduced-motion static equilibrium rendering.
 */

export interface GraphNodeInput {
  id: string;
  label: string;
  tags?: string[];
  unresolved?: boolean;
}

export interface GraphEdgeInput {
  source: string;
  target: string;
}

export interface GraphData {
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
}

export interface GraphFilters {
  search?: string;
  tag?: string;
  showOrphans?: boolean;
  showUnresolved?: boolean;
  maxHops?: number;
  centerId?: string | null;
}

export interface SimNode {
  id: string;
  label: string;
  tags: string[];
  unresolved: boolean;
  degree: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  fixed?: boolean;
}

export interface SimEdge {
  source: string;
  target: string;
}

export interface GraphLayout {
  nodes: SimNode[];
  edges: SimEdge[];
}

/**
 * Compute node degree map (undirected count of incident edges).
 */
export function computeDegrees(nodes: GraphNodeInput[], edges: GraphEdgeInput[]): Map<string, number> {
  const degrees = new Map<string, number>();
  for (const n of nodes) degrees.set(n.id, 0);
  for (const e of edges) {
    if (degrees.has(e.source)) degrees.set(e.source, (degrees.get(e.source) ?? 0) + 1);
    if (degrees.has(e.target)) degrees.set(e.target, (degrees.get(e.target) ?? 0) + 1);
  }
  return degrees;
}

/**
 * Extract an N-hop neighborhood subgraph centered on `centerId`.
 */
export function extractLocalSubgraph(data: GraphData, centerId: string, maxHops = 1): GraphData {
  const hops = Math.max(1, Math.min(4, Math.floor(maxHops)));
  const adj = new Map<string, Set<string>>();
  for (const edge of data.edges) {
    if (!adj.has(edge.source)) adj.set(edge.source, new Set());
    if (!adj.has(edge.target)) adj.set(edge.target, new Set());
    adj.get(edge.source)!.add(edge.target);
    adj.get(edge.target)!.add(edge.source);
  }

  const visited = new Set<string>([centerId]);
  let frontier = [centerId];
  for (let d = 0; d < hops && frontier.length > 0; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      const neighbors = adj.get(id);
      if (!neighbors) continue;
      for (const n of neighbors) {
        if (!visited.has(n)) {
          visited.add(n);
          next.push(n);
        }
      }
    }
    frontier = next;
  }

  const nodeMap = new Map(data.nodes.map(n => [n.id, n]));
  const nodes: GraphNodeInput[] = [];
  for (const id of visited) {
    const existing = nodeMap.get(id);
    nodes.push(existing ?? { id, label: id.split('/').pop()?.replace(/\.md$/i, '') ?? id });
  }
  const edges = data.edges.filter(e => visited.has(e.source) && visited.has(e.target));
  return { nodes, edges };
}

/**
 * Apply search, tag, orphan, unresolved, and local hop filters to graph data.
 */
export function filterGraph(data: GraphData, filters: GraphFilters = {}): GraphData {
  let working = data;
  if (filters.centerId) {
    working = extractLocalSubgraph(working, filters.centerId, filters.maxHops ?? 1);
  }

  const search = (filters.search ?? '').trim().toLowerCase();
  const tag = (filters.tag ?? '').trim().replace(/^#+/, '').toLowerCase();
  const showUnresolved = filters.showUnresolved !== false;
  const showOrphans = filters.showOrphans !== false;

  const baseDegrees = computeDegrees(working.nodes, working.edges);

  let nodes = working.nodes.filter(node => {
    if (!showUnresolved && node.unresolved) return false;
    if (filters.centerId && node.id === filters.centerId) return true;
    if (search && !node.label.toLowerCase().includes(search) && !node.id.toLowerCase().includes(search)) {
      return false;
    }
    if (tag && !(node.tags ?? []).some(t => t.replace(/^#+/, '').toLowerCase() === tag || t.replace(/^#+/, '').toLowerCase().startsWith(`${tag}/`))) {
      return false;
    }
    if (!showOrphans && (baseDegrees.get(node.id) ?? 0) === 0) return false;
    return true;
  });

  const keepIds = new Set(nodes.map(n => n.id));
  const edges = working.edges.filter(e => keepIds.has(e.source) && keepIds.has(e.target));

  if (!showOrphans && (search || tag)) {
    const postDeg = computeDegrees(nodes, edges);
    nodes = nodes.filter(n => n.id === filters.centerId || (postDeg.get(n.id) ?? 0) > 0);
  }

  return { nodes, edges };
}

/**
 * Deterministic golden-angle initial node placement around the origin.
 */
export function createSimulation(data: GraphData, centerId?: string | null): GraphLayout {
  const degrees = computeDegrees(data.nodes, data.edges);
  const count = data.nodes.length;
  const spread = Math.max(48, Math.sqrt(Math.max(1, count)) * 34);
  const goldenAngle = 2.399963229728653;

  const nodes: SimNode[] = data.nodes.map((n, i) => {
    const deg = degrees.get(n.id) ?? 0;
    const isCenter = Boolean(centerId && n.id === centerId);
    const r = isCenter ? 0 : spread * Math.sqrt((i + 1) / Math.max(1, count));
    const angle = i * goldenAngle;
    return {
      id: n.id,
      label: n.label,
      tags: n.tags ?? [],
      unresolved: Boolean(n.unresolved),
      degree: deg,
      x: isCenter ? 0 : Math.cos(angle) * r,
      y: isCenter ? 0 : Math.sin(angle) * r,
      vx: 0,
      vy: 0,
      radius: nodeRadiusForDegree(deg, isCenter),
    };
  });

  const nodeIds = new Set(nodes.map(n => n.id));
  const edges: SimEdge[] = data.edges.filter(e => nodeIds.has(e.source) && nodeIds.has(e.target));
  return { nodes, edges };
}

export function nodeRadiusForDegree(degree: number, isCenter = false): number {
  const base = isCenter ? 7.5 : 4.2;
  return Math.min(14, base + Math.sqrt(Math.max(0, degree)) * 1.45);
}

/**
 * Advance the force simulation by one damped tick.
 * Returns total kinetic energy (used to stop when settled).
 */
export function stepSimulation(layout: GraphLayout, alpha = 1, centerId?: string | null): number {
  const { nodes, edges } = layout;
  const count = nodes.length;
  if (count === 0) return 0;

  const byId = new Map<string, SimNode>();
  for (const n of nodes) byId.set(n.id, n);

  const repulsion = 3600 * alpha;
  const springLen = 115;
  const springK = 0.032 * alpha;
  const gravity = 0.014 * alpha;
  const damping = 0.80;

  // Pairwise Coulomb repulsion (fast O(n^2) up to moderate vaults; bounded distance).
  for (let i = 0; i < count; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < count; j++) {
      const b = nodes[j];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let distSq = dx * dx + dy * dy;
      if (distSq < 1) {
        dx = ((i + j) % 2 === 0 ? 1 : -1) * 0.5;
        dy = 0.5;
        distSq = 0.5;
      }
      if (distSq > 420 * 420) continue;
      const dist = Math.sqrt(distSq);
      const force = repulsion / distSq;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      if (!a.fixed) { a.vx -= fx; a.vy -= fy; }
      if (!b.fixed) { b.vx += fx; b.vy += fy; }
    }
  }

  // Hooke spring attraction along edges.
  for (const edge of edges) {
    const a = byId.get(edge.source);
    const b = byId.get(edge.target);
    if (!a || !b || a === b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.sqrt(dx * dx + dy * dy) || 0.001;
    const force = (dist - springLen) * springK;
    const fx = (dx / dist) * force;
    const fy = (dy / dist) * force;
    if (!a.fixed) { a.vx += fx; a.vy += fy; }
    if (!b.fixed) { b.vx -= fx; b.vy -= fy; }
  }

  // Gentle centering pull & velocity integration.
  let energy = 0;
  for (const n of nodes) {
    if (n.fixed) continue;
    const g = centerId && n.id === centerId ? gravity * 3.5 : gravity;
    n.vx = (n.vx - n.x * g) * damping;
    n.vy = (n.vy - n.y * g) * damping;
    n.x += Math.max(-18, Math.min(18, n.vx));
    n.y += Math.max(-18, Math.min(18, n.vy));
    energy += n.vx * n.vx + n.vy * n.vy;
  }

  return energy;
}

/**
 * Compute a fully settled layout synchronously (ideal for reduced-motion mode & tests).
 */
export function computeGraphLayout(
  data: GraphData,
  options: { iterations?: number; centerId?: string | null } = {},
): GraphLayout {
  const iterations = options.iterations ?? 120;
  const layout = createSimulation(data, options.centerId);
  for (let i = 0; i < iterations; i++) {
    const alpha = Math.max(0.08, 1 - i / iterations);
    const energy = stepSimulation(layout, alpha, options.centerId);
    if (i > 20 && energy < 0.02) break;
  }
  return layout;
}

export interface GraphControllerOptions {
  document: Document;
  container: HTMLElement;
  mode?: 'local' | 'global';
  data?: GraphData;
  activeNodeId?: string | null;
  showControls?: boolean;
  onSelectNode?: (id: string) => void;
}

interface PaletteTokens {
  bg: string;
  node: string;
  nodeActive: string;
  nodeUnresolved: string;
  edge: string;
  edgeActive: string;
  label: string;
  labelMuted: string;
}

function readPalette(doc: Document): PaletteTokens {
  const win = doc.defaultView;
  const styles = win ? win.getComputedStyle(doc.documentElement) : null;
  const isDark = doc.documentElement.dataset.theme === 'dark';
  const get = (name: string, fallback: string) => styles?.getPropertyValue(name).trim() || fallback;
  return {
    bg: get('--bg-canvas', isDark ? '#1c1b19' : '#f7f4ee'),
    node: get('--graph-node', isDark ? '#a59b8c' : '#5a5248'),
    nodeActive: get('--graph-node-active', isDark ? '#63b0b3' : '#2f6b6e'),
    nodeUnresolved: get('--text-muted', isDark ? '#847b6e' : '#776f63'),
    edge: get('--graph-edge', isDark ? 'rgba(181, 171, 156, 0.22)' : 'rgba(82, 75, 66, 0.25)'),
    edgeActive: get('--accent', isDark ? '#63b0b3' : '#2f6b6e'),
    label: isDark ? get('--text-primary', '#ebe5db') : '#24201b',
    labelMuted: isDark ? get('--text-secondary', '#b5ab9c') : '#524b42',
  };
}

export function createGraphController(options: GraphControllerOptions) {
  const { document: doc, container } = options;
  const win = doc.defaultView;
  const mode = options.mode ?? 'local';
  const showControls = options.showControls !== false;

  let rawData: GraphData = options.data ?? { nodes: [], edges: [] };
  let shouldFitView = true;
  let activeId: string | null = options.activeNodeId ?? null;
  let filters: GraphFilters = {
    search: '',
    tag: '',
    showOrphans: mode === 'global',
    showUnresolved: false,
    maxHops: 1,
    centerId: mode === 'local' ? activeId : null,
  };

  let layout: GraphLayout = { nodes: [], edges: [] };
  let rafId: number | null = null;
  let alpha = 1;
  let panX = 0;
  let panY = 0;
  let zoom = 1;
  let hoveredId: string | null = null;
  let draggingNode: SimNode | null = null;
  let panning = false;
  let pointerStart = { x: 0, y: 0, panX: 0, panY: 0, moved: false };
  let destroyed = false;

  const prefersReducedMotion = () =>
    Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  container.classList.add('graph-view', `graph-mode-${mode}`);

  let controlsEl: HTMLElement | null = null;
  if (showControls) {
    controlsEl = doc.createElement('div');
    controlsEl.className = 'graph-controls';

    const searchInput = doc.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'pane-filter-input graph-search-input';
    searchInput.placeholder = 'Filter notes…';
    searchInput.setAttribute('aria-label', 'Filter graph notes');
    searchInput.addEventListener('input', () => {
      filters.search = searchInput.value;
      rebuild();
    });
    controlsEl.append(searchInput);

    const toggleRow = doc.createElement('div');
    toggleRow.className = 'graph-toggle-row';

    if (mode === 'local') {
      const hopLabel = doc.createElement('label');
      hopLabel.className = 'graph-control-inline';
      hopLabel.textContent = 'Depth';
      const hopSelect = doc.createElement('select');
      hopSelect.className = 'graph-select';
      hopSelect.setAttribute('aria-label', 'Graph hop depth');
      for (const h of [1, 2, 3]) {
        const opt = doc.createElement('option');
        opt.value = String(h);
        opt.textContent = `${h} hop${h > 1 ? 's' : ''}`;
        if (h === filters.maxHops) opt.selected = true;
        hopSelect.append(opt);
      }
      hopSelect.addEventListener('change', () => {
        filters.maxHops = Number(hopSelect.value) || 1;
        rebuild();
      });
      hopLabel.append(hopSelect);
      toggleRow.append(hopLabel);
    }

    const orphanLabel = doc.createElement('label');
    orphanLabel.className = 'graph-control-check';
    const orphanBox = doc.createElement('input');
    orphanBox.type = 'checkbox';
    orphanBox.checked = Boolean(filters.showOrphans);
    orphanBox.addEventListener('change', () => {
      filters.showOrphans = orphanBox.checked;
      rebuild();
    });
    orphanLabel.append(orphanBox, doc.createTextNode('Orphans'));
    toggleRow.append(orphanLabel);

    const resetBtn = doc.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'graph-reset-btn';
    resetBtn.textContent = 'Center';
    resetBtn.addEventListener('click', () => {
      shouldFitView = true;
      draw();
    });
    toggleRow.append(resetBtn);

    controlsEl.append(toggleRow);
  }

  const canvasWrap = doc.createElement('div');
  canvasWrap.className = 'graph-canvas-wrap';

  const canvas = doc.createElement('canvas');
  canvas.className = 'graph-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', mode === 'local' ? 'Local note connection graph' : 'Vault note connection graph');
  canvas.tabIndex = 0;

  const emptyEl = doc.createElement('p');
  emptyEl.className = 'graph-empty empty-note';
  emptyEl.textContent = mode === 'local' ? 'Open a note to see its connections.' : 'No notes match the current filter.';
  emptyEl.hidden = true;

  canvasWrap.append(canvas, emptyEl);
  container.replaceChildren(...(controlsEl ? [controlsEl, canvasWrap] : [canvasWrap]));

  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;

  function resize() {
    const rect = canvasWrap.getBoundingClientRect();
    const width = Math.max(120, Math.floor(rect.width || 240));
    const height = Math.max(120, Math.floor(rect.height || 220));
    const dpr = Math.min(2, win?.devicePixelRatio || 1);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    draw();
  }

  function screenToWorld(clientX: number, clientY: number) {
    const rect = canvas.getBoundingClientRect();
    const sx = clientX - rect.left - rect.width / 2 - panX;
    const sy = clientY - rect.top - rect.height / 2 - panY;
    return { x: sx / zoom, y: sy / zoom };
  }

  function hitTest(wx: number, wy: number): SimNode | null {
    for (let i = layout.nodes.length - 1; i >= 0; i--) {
      const n = layout.nodes[i];
      const dx = wx - n.x;
      const dy = wy - n.y;
      const hitR = n.radius + 5 / zoom;
      if (dx * dx + dy * dy <= hitR * hitR) return n;
    }
    return null;
  }

  function neighborSet(nodeId: string | null): Set<string> {
    const out = new Set<string>();
    if (!nodeId) return out;
    out.add(nodeId);
    for (const e of layout.edges) {
      if (e.source === nodeId) out.add(e.target);
      if (e.target === nodeId) out.add(e.source);
    }
    return out;
  }

  function draw() {
    if (!ctx || destroyed) return;
    const dpr = Math.min(2, win?.devicePixelRatio || 1);
    const width = canvas.width / dpr;
    const height = canvas.height / dpr;
    const pal = readPalette(doc);

    // Auto-fit zoom on initial draw or reset so all nodes sit comfortably inside view.
    if (shouldFitView && layout.nodes.length > 0 && width > 0 && height > 0) {
      shouldFitView = false;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const n of layout.nodes) {
        minX = Math.min(minX, n.x - n.radius - 16);
        maxX = Math.max(maxX, n.x + n.radius + 16);
        minY = Math.min(minY, n.y - n.radius - 16);
        maxY = Math.max(maxY, n.y + n.radius + 16);
      }
      const spanX = Math.max(80, maxX - minX);
      const spanY = Math.max(80, maxY - minY);
      const pad = 0.84;
      zoom = Math.max(0.35, Math.min(1.8, Math.min((width * pad) / spanX, (height * pad) / spanY)));
      panX = -((minX + maxX) / 2) * zoom;
      panY = -((minY + maxY) / 2) * zoom;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);
    ctx.translate(width / 2 + panX, height / 2 + panY);
    ctx.scale(zoom, zoom);

    const byId = new Map(layout.nodes.map(n => [n.id, n]));
    const focusId = hoveredId ?? (mode === 'local' ? activeId : null);
    const focusSet = hoveredId ? neighborSet(hoveredId) : null;

    // Edges
    for (const edge of layout.edges) {
      const a = byId.get(edge.source);
      const b = byId.get(edge.target);
      if (!a || !b) continue;
      const isHighlighted = Boolean(hoveredId && (edge.source === hoveredId || edge.target === hoveredId));
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = isHighlighted ? pal.edgeActive : pal.edge;
      ctx.lineWidth = isHighlighted ? 1.5 / zoom : 1 / zoom;
      ctx.globalAlpha = focusSet && !isHighlighted ? 0.18 : 1;
      ctx.stroke();
    }

    // Nodes
    ctx.globalAlpha = 1;
    for (const n of layout.nodes) {
      const isActive = n.id === activeId;
      const isHovered = n.id === hoveredId;
      const dimmed = focusSet && !focusSet.has(n.id);
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
      ctx.fillStyle = isActive || isHovered ? pal.nodeActive : n.unresolved ? pal.nodeUnresolved : pal.node;
      ctx.globalAlpha = dimmed ? 0.25 : n.unresolved ? 0.55 : 0.92;
      ctx.fill();

      if (isActive || isHovered) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius + 3, 0, Math.PI * 2);
        ctx.strokeStyle = pal.nodeActive;
        ctx.lineWidth = 1.4 / zoom;
        ctx.globalAlpha = 0.45;
        ctx.stroke();
      }
    }

    // Labels with bounding-box collision culling (priority: hovered/active > degree)
    // and horizontal clamping so edge labels stay inside the canvas.
    ctx.globalAlpha = 1;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const fontSize = Math.max(9.5, 11 / Math.sqrt(zoom));
    ctx.font = `500 ${fontSize}px ui-sans-serif, system-ui, sans-serif`;

    const hubThreshold = layout.nodes.length > 20 ? 3 : 0;
    const candidates = [...layout.nodes].sort((a, b) => {
      const pa = a.id === hoveredId ? 3 : a.id === activeId ? 2 : focusSet?.has(a.id) ? 1 : 0;
      const pb = b.id === hoveredId ? 3 : b.id === activeId ? 2 : focusSet?.has(b.id) ? 1 : 0;
      return pb - pa || b.degree - a.degree;
    });

    const placedBoxes: Array<{ l: number; r: number; t: number; b: number }> = [];
    const halfViewW = (width / 2) / zoom;
    const centerWorldX = -panX / zoom;
    const minWorldX = centerWorldX - halfViewW + 4 / zoom;
    const maxWorldX = centerWorldX + halfViewW - 4 / zoom;

    for (const n of candidates) {
      const isPriority = n.id === hoveredId || n.id === activeId;
      const showLabel =
        isPriority ||
        n.id === focusId ||
        Boolean(focusSet?.has(n.id)) ||
        mode === 'local' ||
        layout.nodes.length <= 16 ||
        zoom >= 1.35 ||
        (zoom >= 0.65 && n.degree >= hubThreshold);
      if (!showLabel) continue;

      const textWidth = typeof ctx.measureText === 'function'
        ? ctx.measureText(n.label).width
        : n.label.length * fontSize * 0.56;
      let lx = n.x;
      const ly = n.y + n.radius + 4;
      const halfW = textWidth / 2;
      if (mode === 'local') {
        if (lx - halfW < minWorldX) lx = minWorldX + halfW;
        if (lx + halfW > maxWorldX) lx = maxWorldX - halfW;
      }
      const pad = 2 / zoom;
      const box = { l: lx - halfW - pad, r: lx + halfW + pad, t: ly - pad, b: ly + fontSize + pad };
      if (!isPriority && placedBoxes.some((p) => box.l < p.r && box.r > p.l && box.t < p.b && box.b > p.t)) {
        continue;
      }
      placedBoxes.push(box);

      const dimmed = focusSet && !focusSet.has(n.id);
      ctx.globalAlpha = dimmed ? 0.2 : isPriority ? 1 : 0.88;
      ctx.fillStyle = isPriority ? pal.label : pal.labelMuted;
      ctx.fillText(n.label, lx, ly);
    }

    ctx.restore();
  }

  function stopLoop() {
    if (rafId !== null && win) {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function startLoop() {
    stopLoop();
    if (!win || layout.nodes.length === 0) return;
    if (prefersReducedMotion()) {
      for (let i = 0; i < 100; i++) {
        stepSimulation(layout, Math.max(0.1, 1 - i / 100), activeId);
      }
      shouldFitView = true;
      draw();
      return;
    }
    const tick = () => {
      if (destroyed) return;
      const energy = stepSimulation(layout, alpha, activeId);
      alpha = Math.max(0.06, alpha * 0.985);
      draw();
      if (energy > 0.03 || alpha > 0.1 || draggingNode) {
        rafId = win.requestAnimationFrame(tick);
      } else {
        rafId = null;
        shouldFitView = true;
        draw();
      }
    };
    rafId = win.requestAnimationFrame(tick);
  }

  function rebuild() {
    filters.centerId = mode === 'local' ? activeId : null;
    if (mode === 'local' && !activeId) {
      layout = { nodes: [], edges: [] };
      emptyEl.hidden = false;
      stopLoop();
      draw();
      return;
    }
    const filtered = filterGraph(rawData, filters);
    if (filtered.nodes.length === 0) {
      layout = { nodes: [], edges: [] };
      emptyEl.hidden = false;
      stopLoop();
      draw();
      return;
    }
    emptyEl.hidden = true;
    layout = createSimulation(filtered, filters.centerId);
    alpha = 1;
    startLoop();
  }

  const onPointerDown = (ev: PointerEvent) => {
    const world = screenToWorld(ev.clientX, ev.clientY);
    const hit = hitTest(world.x, world.y);
    pointerStart = { x: ev.clientX, y: ev.clientY, panX, panY, moved: false };
    if (hit) {
      draggingNode = hit;
      hit.fixed = true;
      alpha = Math.max(alpha, 0.35);
      if (!prefersReducedMotion()) startLoop();
    } else {
      panning = true;
    }
    canvas.setPointerCapture?.(ev.pointerId);
  };

  const onPointerMove = (ev: PointerEvent) => {
    const dx = ev.clientX - pointerStart.x;
    const dy = ev.clientY - pointerStart.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) pointerStart.moved = true;

    if (draggingNode) {
      const world = screenToWorld(ev.clientX, ev.clientY);
      draggingNode.x = world.x;
      draggingNode.y = world.y;
      draggingNode.vx = 0;
      draggingNode.vy = 0;
      draw();
      return;
    }
    if (panning) {
      panX = pointerStart.panX + dx;
      panY = pointerStart.panY + dy;
      draw();
      return;
    }
    const world = screenToWorld(ev.clientX, ev.clientY);
    const hit = hitTest(world.x, world.y);
    const nextHover = hit?.id ?? null;
    if (nextHover !== hoveredId) {
      hoveredId = nextHover;
      canvas.style.cursor = nextHover ? 'pointer' : 'grab';
      canvas.title = hit ? hit.id : '';
      draw();
    }
  };

  const onPointerUp = (ev: PointerEvent) => {
    const wasMoved = pointerStart.moved;
    const released = draggingNode;
    if (draggingNode) {
      draggingNode.fixed = false;
      draggingNode = null;
    }
    panning = false;
    canvas.releasePointerCapture?.(ev.pointerId);

    if (!wasMoved) {
      const world = screenToWorld(ev.clientX, ev.clientY);
      const hit = released ?? hitTest(world.x, world.y);
      if (hit && !hit.unresolved) {
        options.onSelectNode?.(hit.id);
      }
    }
  };

  const onWheel = (ev: WheelEvent) => {
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.12 : 0.89;
    zoom = Math.max(0.35, Math.min(3.5, zoom * factor));
    draw();
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  let resizeObserver: ResizeObserver | null = null;
  if (win && typeof win.ResizeObserver === 'function') {
    resizeObserver = new win.ResizeObserver(() => resize());
    resizeObserver.observe(canvasWrap);
  }

  resize();
  rebuild();

  return {
    setData(data: GraphData, nextActiveId?: string | null) {
      rawData = data;
      if (nextActiveId !== undefined) activeId = nextActiveId;
      rebuild();
    },
    setActiveNode(id: string | null) {
      if (id === activeId) return;
      activeId = id;
      panX = 0;
      panY = 0;
      rebuild();
    },
    setFilters(patch: Partial<GraphFilters>) {
      filters = { ...filters, ...patch };
      rebuild();
    },
    redraw: draw,
    resize,
    destroy() {
      destroyed = true;
      stopLoop();
      resizeObserver?.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      container.replaceChildren();
    },
  };
}
