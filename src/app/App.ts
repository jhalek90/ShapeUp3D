import * as THREE from 'three';
import { Vec3 } from '../core/math';
import { LockedError, Model } from '../core/Model';
import { explode, instanceBounds, makeGroup } from '../core/groups';
import { makeUnique } from '../core/outliner';
import { flipAlong, type MirrorAxis } from '../core/mirror';
import { getMaterial } from '../core/materials';
import { paintFaces, paintInstances } from '../core/paint';
import { PaintBucketTool, PaintSettings } from '../tools/PaintBucketTool';
import { PaintPanel } from './PaintPanel';
import { OutlinerPanel } from './OutlinerPanel';
import { ForeignCache, type ForeignGeometry } from '../core/scene';
import { InferenceEngine, viewFromCamera } from '../inference/InferenceEngine';
import { Arc3Tool, PieTool } from '../tools/Arc3Tool';
import { ArcTool } from '../tools/ArcTool';
import { CircleTool } from '../tools/CircleTool';
import { EraserTool } from '../tools/EraserTool';
import { EdgeTreatmentTool } from '../tools/EdgeTreatmentTool';
import { ThreadTool } from '../tools/ThreadTool';
import { threadOptionsDialog } from './ThreadDialog';
import { FollowMeTool } from '../tools/FollowMeTool';
import { LineTool } from '../tools/LineTool';
import { MirrorTool } from '../tools/MirrorTool';
import { MoveTool } from '../tools/MoveTool';
import { PasteTool } from '../tools/PasteTool';
import { eraseItems } from '../core/clipboard';
import { OrbitTool, PanTool, ZoomTool } from '../tools/navigationTools';
import { OffsetFacesTool } from '../tools/OffsetFacesTool';
import { OffsetTool } from '../tools/OffsetTool';
import { PushPullTool } from '../tools/PushPullTool';
import { RectangleTool } from '../tools/RectangleTool';
import { ProtractorTool } from '../tools/ProtractorTool';
import { RotateTool } from '../tools/RotateTool';
import { ScaleTool } from '../tools/ScaleTool';
import { TapeMeasureTool } from '../tools/TapeMeasureTool';
import { GuideRenderer } from '../viewport/GuideRenderer';
import { SelectTool } from '../tools/SelectTool';
import { SolidTool, solidOptions } from '../tools/SolidTool';
import type { ToolContext } from '../tools/Tool';
import { ToolManager } from '../tools/ToolManager';
import { Menu, type MenuItem } from '../ui/Menu';
import { StatusBar } from '../ui/StatusBar';
import { Toolbar, type ToolbarItem } from '../ui/Toolbar';
import { ThemeController, themeLabel, type ThemeChoice } from '../ui/theme';
import { THEME_SHORTCUT, themeButton } from '../ui/ThemeButton';
import { setViewPalette, VIEW_PALETTES, withLightView } from '../viewport/viewTheme';
import type { LengthFormat } from '../units/length';
import { CameraController, type StandardView } from '../viewport/CameraController';
import { InputRouter } from '../viewport/InputRouter';
import { Navigator } from '../viewport/Navigator';
import { ORBIT_AROUND_LABELS, type OrbitAround } from '../viewport/pivot';
import { ViewCube } from '../viewport/ViewCube';
import { ModelRenderer } from '../viewport/ModelRenderer';
import { Overlay } from '../viewport/Overlay';
import { PrintOverlay } from '../viewport/PrintOverlay';
import { Viewport } from '../viewport/Viewport';
import { DocumentController } from './DocumentController';
import { InspectorController } from './InspectorController';
import { PrintController } from './PrintController';
import { SolidController } from './SolidController';
import { StlController } from './StlController';
import { Selection } from './Selection';
import { ClipboardController } from './ClipboardController';
import { AgentAccess } from '../agent/AgentAccess';
import type { AgentHost, StandardViewName, ZoomMode } from '../agent/handlers';

const APP_VERSION = '0.0.1';

/** Characters that start typing into the Measurements box ([ and < start a Move point / vector). */
const MEASUREMENT_START = /^[0-9.,;'"\-+/x*[<]$/;

export class App {
  readonly format: LengthFormat = { unit: 'mm', precision: 2 };
  readonly model = new Model();
  readonly selection = new Selection(this.model);
  /** The Paint Bucket's current colour (shared by the tool and the Colours panel). */
  readonly paint = new PaintSettings();
  readonly camera = new CameraController();
  readonly viewport: Viewport;
  readonly tools: ToolManager;
  private readonly statusBar: StatusBar;
  private readonly shortcuts: Record<string, () => void>;
  readonly document: DocumentController;
  readonly stl: StlController;
  readonly solids: SolidController;
  readonly inspector: InspectorController;
  readonly print: PrintController;
  readonly outliner: OutlinerPanel;
  readonly clipboard: ClipboardController;
  private readonly pasteTool = new PasteTool();
  /** The tool to return to once a paste is placed or cancelled. */
  private pasteReturn = 'select';
  /** Cursor over the view (viewport pixels), or null when it is elsewhere; where Paste starts. */
  private cursor: { x: number; y: number } | null = null;
  /** Agent access (MCP bridge); null only in builds made with VITE_AGENT_BRIDGE=0. */
  readonly agent: AgentAccess | null = null;
  /** UI theme (Dark / Light / Auto); index.html already applied it before first paint. */
  readonly theme = new ThemeController();

  constructor() {
    this.theme.onChange((t) => setViewPalette(VIEW_PALETTES[t]));
    this.viewport = new Viewport(byId('viewport'), this.camera);
    this.statusBar = new StatusBar(this.format.unit);

    const renderer = new ModelRenderer(this.model, this.viewport.modelRoot);
    const guides = new GuideRenderer(this.model, this.viewport.scene, this.camera);
    this.viewport.beforeRender.push(() => {
      renderer.update();
      guides.update();
    });
    this.selection.onChange(() => renderer.setHighlight('selection', this.selection.faces, this.selection.edges, this.selection.instances));

    // Camera navigation: pivot rules, pivot marker, "find your model" hint, view cube.
    const nav = new Navigator(this.viewport, () => this.selectionBox());
    this.viewport.navigator = nav;
    nav.onHint = (text) => this.statusBar.setTransientHint(text);
    nav.onMessage = (text) => this.statusBar.setHint(text);
    nav.onFind = () => this.zoomExtents();
    this.selection.onChange(() => nav.clearPivot());
    this.viewport.beforeRender.push(() => this.camera.setModelBounds(this.modelBox()));
    const cube = new ViewCube(
      this.viewport.container,
      () => this.camera.quaternion,
      (view) => this.setView(view),
      (dx, dy, phase) => nav.cubeOrbit(dx, dy, phase),
    );
    this.viewport.widgets.push(cube);
    // Written out (not a helper call) so builds with VITE_AGENT_BRIDGE=0 drop the agent code entirely.
    if (import.meta.env.DEV || import.meta.env.VITE_AGENT_BRIDGE !== '0') this.agent = new AgentAccess(this.agentHost(), byId('statusbar'), (text) => this.statusBar.setHint(text));
    const overlay = new Overlay(byId('viewport'), this.camera);
    this.viewport.afterRender.push(() => {
      overlay.begin();
      guides.drawPoints(overlay);
      for (const [a, b] of this.stl.problems) overlay.line(a, b, { color: '#e02424', width: 3 });
      for (const [a, b, color] of this.inspector.marks) overlay.line(a, b, { color, width: 3 });
      for (const [a, b, color] of this.print.marks) overlay.line(a, b, { color, width: 3 });
      this.tools.draw(overlay);
      const now = performance.now();
      nav.draw(overlay, now);
      nav.updateLostHint(now);
      cube.draw();
    });

    const ctx: ToolContext = {
      model: this.model,
      viewport: this.viewport,
      camera: this.camera,
      inference: new InferenceEngine(() => this.snapSources(), viewFromCamera(this.camera, () => this.viewport.size)),
      selection: this.selection,
      format: this.format,
      highlight: (faces = [], edges = [], instances = []) => renderer.setHighlight('hover', faces, edges, instances),
      facing: () => Vec3.from(this.camera.forward).negate(),
      setStatus: (text) => this.statusBar.setHint(text),
      setMeasurement: (label, value) => this.statusBar.setMeasurement(label, value),
      setCursor: (cursor) => (this.viewport.canvas.style.cursor = cursor),
    };
    this.tools = new ToolManager(ctx);
    this.tools.register(
      new SelectTool(),
      new EraserTool(),
      new LineTool(),
      new ArcTool(),
      new Arc3Tool(),
      new PieTool(),
      new RectangleTool(),
      new CircleTool('circle', 'Circle', 'C', 'circle', 24),
      new CircleTool('polygon', 'Polygon', undefined, 'polygon', 6),
      new OffsetTool(),
      new PushPullTool(),
      new FollowMeTool(),
      new EdgeTreatmentTool('fillet'),
      new EdgeTreatmentTool('chamfer'),
      new ThreadTool(),
      new OffsetFacesTool(),
      new MoveTool(),
      new RotateTool(),
      new ScaleTool(),
      new MirrorTool(),
      new PaintBucketTool(this.paint, (hex) => renderer.setHoverColor(hex)),
      new TapeMeasureTool(),
      new ProtractorTool(),
      new SolidTool('union', 'union', 'U', (op, insts) => this.solids.run(op, insts)),
      new SolidTool('subtract', 'subtract', 'B', (op, insts) => this.solids.run(op, insts)),
      new SolidTool('intersect', 'intersect', 'I', (op, insts) => this.solids.run(op, insts)),
      new SolidTool('trim', 'trim', undefined, (op, insts) => this.solids.run(op, insts)),
      new SolidTool('split', 'split', undefined, (op, insts) => this.solids.run(op, insts)),
      new SolidTool('outerShell', 'outershell', undefined, (op, insts) => this.solids.run(op, insts)),
      new OrbitTool(),
      new PanTool(),
      new ZoomTool(),
      this.pasteTool,
    );
    const canvas = this.viewport.canvas;
    canvas.addEventListener('pointermove', (e) => {
      const { x, y } = this.viewport.toViewport(e.clientX, e.clientY);
      this.cursor = { x, y };
    });
    canvas.addEventListener('pointerleave', () => (this.cursor = null));
    this.clipboard = new ClipboardController({
      model: this.model,
      selection: this.selection,
      setStatus: (text) => this.statusBar.setHint(text),
      cancelTool: () => this.tools.cancel(),
      startPaste: (payload, unique) => this.startPaste(payload, unique),
    });

    new Toolbar(byId('toolbar'), this.toolbarItems(), this.tools);
    const paintPanel = new PaintPanel(byId('viewport'), this.paint, this.model, () => this.paintSelection(), () => this.tools.activate('select'));
    this.tools.onChange((tool) => paintPanel.show(tool.id === 'paint'));
    new InputRouter(this.viewport, this.tools);
    this.outliner = new OutlinerPanel(byId('workspace'), byId('viewport'), {
      model: this.model,
      selection: this.selection,
      setStatus: (text) => this.statusBar.setHint(text),
      cancelTool: () => this.tools.cancel(),
      makeGroup: (kind) => this.makeGroup(kind),
      explodeSelection: () => this.explodeSelection(),
    });
    // An operation refused because it would change a locked group (from a menu or shortcut):
    // the model is already restored; say why instead of failing silently.
    const locked = (err: unknown) => {
      if (!(err instanceof LockedError)) return false;
      this.statusBar.setHint(err.message);
      return true;
    };
    window.addEventListener('error', (e) => {
      if (locked(e.error)) e.preventDefault();
    });
    window.addEventListener('unhandledrejection', (e) => {
      if (locked(e.reason)) e.preventDefault();
    });

    this.shortcuts = {
      Space: () => this.tools.activate('select'),
      E: () => this.tools.activate('eraser'),
      L: () => this.tools.activate('line'),
      R: () => this.tools.activate('rectangle'),
      A: () => this.tools.activate('arc'),
      'Shift+A': () => this.tools.activate('arc3'),
      C: () => this.tools.activate('circle'),
      F: () => this.tools.activate('offset'),
      P: () => this.tools.activate('pushpull'),
      // SketchUp has no default for Follow Me; W was free ("sweep").
      W: () => this.tools.activate('followme'),
      // No SketchUp defaults for these either; K was free.
      K: () => this.tools.activate('fillet'),
      'Shift+K': () => this.tools.activate('chamfer'),
      J: () => this.tools.activate('thread'),
      M: () => this.tools.activate('move'),
      Q: () => this.tools.activate('rotate'),
      S: () => this.tools.activate('scale'),
      // SketchUp has no Mirror tool; Shift+M ("mirror move") was free.
      'Shift+M': () => this.tools.activate('mirror'),
      // SketchUp's Paint Bucket is B, which is Subtract here. Plain X can't be used:
      // it starts typing in the Measurements box ("3x" copy arrays).
      'Shift+B': () => this.tools.activate('paint'),
      // Flip Along (SketchUp's context menu): Alt+X/Y/Z on world axes, Alt+Shift on the group's own.
      'Alt+X': () => this.flipSelection('x', 'world'),
      'Alt+Y': () => this.flipSelection('y', 'world'),
      'Alt+Z': () => this.flipSelection('z', 'world'),
      'Alt+Shift+X': () => this.flipSelection('x', 'own'),
      'Alt+Shift+Y': () => this.flipSelection('y', 'own'),
      'Alt+Shift+Z': () => this.flipSelection('z', 'own'),
      T: () => this.tools.activate('tape'),
      U: () => this.tools.activate('union'),
      B: () => this.tools.activate('subtract'),
      I: () => this.tools.activate('intersect'),
      Delete: () => this.eraseSelection(),
      G: () => this.makeGroup('component'),
      'Ctrl+G': () => this.makeGroup('group'),
      'Ctrl+A': () => this.selectAll(),
      // (Browsers reserve Ctrl+T / Ctrl+N, so these differ from SketchUp.)
      'Ctrl+Shift+A': () => this.selection.clear(),
      'Ctrl+O': () => void this.document.open(),
      'Ctrl+S': () => void this.document.save(),
      'Ctrl+Shift+S': () => void this.document.saveAs(),
      'Ctrl+E': () => void this.stl.exportStl(),
      O: () => this.tools.activate('orbit'),
      H: () => this.tools.activate('pan'),
      Z: () => this.tools.activate('zoom'),
      'Shift+Z': () => this.zoomExtents(),
      // SketchUp's F is Offset, so Frame Selection is Shift+F.
      'Shift+F': () => this.zoomSelection(),
      Home: () => this.resetView(),
      'Ctrl+Z': () => this.undo(),
      'Ctrl+Y': () => this.redo(),
      'Ctrl+Shift+Z': () => this.redo(),
      F2: () => this.outliner.renameCurrent(),
      // SketchUp has no default here; D was free ("dark").
      [THEME_SHORTCUT]: () => this.cycleTheme(),
    };

    this.statusBar.onSubmit = (text) => this.enterMeasurement(text);
    this.statusBar.onEscape = () => this.tools.cancel();
    this.document = new DocumentController(
      this.model,
      this.format,
      this.camera,
      () => this.statusBar.setUnit(this.format.unit),
      (text) => this.statusBar.setHint(text),
    );
    this.stl = new StlController(
      this.model,
      this.selection,
      () => this.document.fileName,
      (text) => this.statusBar.setHint(text),
      () => this.zoomExtents(),
    );
    this.inspector = new InspectorController(this.model, this.selection, this.format, (text) => this.statusBar.setHint(text));
    this.print = new PrintController(this.model, this.selection, this.format, this.camera, new PrintOverlay(this.viewport.scene), (text) =>
      this.statusBar.setHint(text),
    );
    this.solids = new SolidController(this.model, this.selection, this.stl, (text) => this.statusBar.setHint(text), (insts) => void this.inspector.open(insts));
    this.statusBar.onUnitsChange = (unit) => {
      this.format.unit = unit;
      this.document.markDirty();
    };

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', (e) => {
      if (!isEditable(e.target)) this.tools.keyUp(e);
    });

    // Say which group is open, if any.
    let context = '';
    this.model.onChange(() => {
      const path = this.model.editPath.join('/');
      if (path === context) return;
      context = path;
      const def = this.model.activeDefinition;
      this.statusBar.setHint(def ? `Editing ${def.name}. Click outside it or press Esc to close.` : 'Closed the group.');
    });

    this.tools.activate('select');
    void this.document.restore();
  }

  private readonly foreignCache = new ForeignCache();
  private foreign: ForeignGeometry | undefined;
  private foreignVersion = -1;

  /** What snapping sees: the mesh being edited, and everything else in world coordinates. */
  private snapSources(): { active: import('../core/Mesh').Mesh; foreign?: ForeignGeometry } {
    // Live previews only change the active mesh, so the outside stays valid while they run.
    if (!this.model.previewing && this.foreignVersion !== this.model.version) {
      this.foreign = this.foreignCache.build(this.model);
      this.foreignVersion = this.model.version;
    }
    return { active: this.model.active, foreign: this.foreign };
  }

  /** Hangs pasted content on the cursor (the Paste tool), returning to the current tool afterwards. */
  private startPaste(payload: import('../core/clipboard').ClipboardPayload, unique: boolean): void {
    const active = this.tools.active?.id;
    if (active && active !== 'paste') this.pasteReturn = active;
    this.pasteTool.prepare({
      payload,
      unique,
      cursor: this.cursor,
      done: (message) => {
        if (this.tools.active === this.pasteTool && !this.pasteTool.placing) this.tools.activate(this.pasteReturn);
        if (message) this.statusBar.setHint(message);
      },
    });
    this.tools.activate('paste');
  }

  makeGroup(kind: 'group' | 'component'): void {
    const { faces, edges, instances } = this.selection;
    if (faces.length + edges.length + instances.length === 0) {
      this.statusBar.setHint(`Select something first to make a ${kind}.`);
      return;
    }
    this.tools.cancel();
    const inst = this.model.transact(kind === 'group' ? 'Make Group' : 'Make Component', (m, model) => makeGroup(model, m, faces, edges, instances, kind));
    if (inst) this.selection.set([inst]);
  }

  /** Paints the selected faces and groups/components with the current colour (one undo step). */
  paintSelection(): void {
    const { faces, instances } = this.selection;
    if (faces.length + instances.length === 0) {
      this.statusBar.setHint('Select faces, groups or components first, then Paint Selection.');
      return;
    }
    const material = this.paint.material;
    this.model.transact('Paint Selection', () => {
      paintFaces(faces, material);
      paintInstances(instances, material);
    });
    const name = material ? (getMaterial(material)?.name ?? material) : 'the default';
    this.statusBar.setHint(`Painted ${faces.length + instances.length} selected item${faces.length + instances.length === 1 ? '' : 's'} ${name}.`);
  }

  /** Tools → Thread Options…: edit the settings, then (re)start the Thread tool with them. */
  async threadOptions(): Promise<void> {
    const ok = await threadOptionsDialog(this.format, (text) => this.statusBar.setHint(text));
    if (!ok) return;
    const tool = this.tools.get('thread') as ThreadTool | undefined;
    if (this.tools.active?.id === 'thread') tool?.refresh();
    else this.tools.activate('thread');
  }

  explodeSelection(): void {
    const instances = this.selection.instances;
    if (instances.length === 0) {
      this.statusBar.setHint('Select a group or component to explode.');
      return;
    }
    this.tools.cancel();
    this.model.transact('Explode', (m, model) => {
      for (const inst of instances) explode(model, m, inst);
    });
    this.selection.clear();
  }

  /** Make Unique: the selected component copies each get their own definition. */
  makeUniqueSelection(): void {
    const comps = this.selection.instances.filter((i) => this.model.definitions.get(i.definition)?.kind === 'component');
    if (comps.length === 0) {
      this.statusBar.setHint('Select a component copy to make it unique.');
      return;
    }
    this.tools.cancel();
    const made = this.model.transact('Make Unique', (_m, model) => comps.map((i) => makeUnique(model, i)).filter((d) => d).length, { scope: 'all', allowLocked: true });
    this.statusBar.setHint(made ? `Made ${made} cop${made === 1 ? 'y' : 'ies'} unique: editing ${made === 1 ? 'it' : 'them'} no longer changes the others.` : 'Already unique: no other copies share this definition.');
  }

  /** Flip Along: mirrors the selection in place along an axis through its centre. */
  flipSelection(axis: MirrorAxis, frame: 'world' | 'own'): void {
    const { faces, edges, instances } = this.selection;
    if (faces.length + edges.length + instances.length === 0) {
      this.statusBar.setHint('Select something to flip first.');
      return;
    }
    if (frame === 'own' && instances.length === 0) {
      this.statusBar.setHint("Flip along the group's axes needs a group or component selected.");
      return;
    }
    this.tools.cancel();
    const name = { x: 'Red', y: 'Green', z: 'Blue' }[axis];
    this.model.transact(`Flip Along ${name}`, (m, model) => flipAlong(model, m, { faces, edges, instances }, axis, frame));
    this.statusBar.setHint(`Flipped along ${frame === 'own' ? "the group's own" : 'the'} ${name.toLowerCase()} axis.`);
  }

  intersect(mode: 'model' | 'selection' | 'context'): void {
    this.tools.cancel();
    this.inspector.intersect(mode);
  }

  zoomExtents(animate = true): void {
    this.viewport.navigator.clearPivot();
    const box = this.modelBox();
    this.camera.zoomExtents(box ? box.getBoundingSphere(new THREE.Sphere()) : this.viewport.extentsSphere(), animate);
  }

  /** Home: the iso view, framing the whole model. */
  resetView(animate = true): void {
    this.viewport.navigator.clearPivot();
    const box = this.modelBox();
    this.camera.zoomExtents(box ? box.getBoundingSphere(new THREE.Sphere()) : this.viewport.extentsSphere(), animate, 'iso');
  }

  private modelBoxCache: { version: number; box: THREE.Box3 | null } | null = null;

  /**
   * Bounds of all geometry, groups included, measured on the model itself (the rendered
   * copy may be a frame behind). Cached per model version; null for an empty model.
   */
  modelBox(): THREE.Box3 | null {
    const version = this.model.version;
    if (this.modelBoxCache?.version === version) return this.modelBoxCache.box;
    const box = new THREE.Box3();
    const p = new THREE.Vector3();
    this.model.traverse((mesh, t) => {
      for (const v of mesh.vertices.values()) {
        const w = t.apply(v.pos);
        box.expandByPoint(p.set(w.x, w.y, w.z));
      }
    });
    this.modelBoxCache = { version, box: box.isEmpty() ? null : box };
    return this.modelBoxCache.box;
  }

  /** Bounds of the selection, or null when nothing is selected. */
  selectionBox(): THREE.Box3 | null {
    const box = new THREE.Box3();
    const add = (p: { x: number; y: number; z: number }) => box.expandByPoint(new THREE.Vector3(p.x, p.y, p.z));
    for (const f of this.selection.faces) f.vertices.forEach((v) => add(v.pos));
    for (const e of this.selection.edges) [e.v0, e.v1].forEach((v) => add(v.pos));
    for (const i of this.selection.instances) {
      const b = instanceBounds(this.model, i);
      if (b) [b.min, b.max].forEach(add);
    }
    return box.isEmpty() ? null : box;
  }

  /** Zooms to the selection (falls back to the extents when nothing is selected). */
  zoomSelection(animate = true): void {
    const box = this.selectionBox();
    if (!box) return this.zoomExtents(animate);
    this.camera.zoomExtents(box.getBoundingSphere(new THREE.Sphere()), animate);
  }

  /** What agent tools see of the app: the model, selection and view (see src/agent). */
  private agentHost(): AgentHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const app = this;
    const zoom = (z: ZoomMode) => (z === 'extents' ? this.zoomExtents(false) : z === 'selection' ? this.zoomSelection(false) : undefined);
    return {
      model: this.model,
      selection: this.selection,
      version: APP_VERSION,
      info: () => ({ fileName: this.document.fileName, dirty: this.document.isDirty, units: this.format.unit, tool: this.tools.active?.name ?? null }),
      cancelTool: () => this.tools.cancel(),
      // The same clipboard as Ctrl+C / Ctrl+V (created after the agent host, hence the accessors).
      clipboard: {
        get current() {
          return app.clipboard?.current ?? null;
        },
        set current(p) {
          if (app.clipboard) app.clipboard.current = p;
        },
      },
      view: {
        screenshot: async ({ view, zoom: z, width }) => {
          const cam = this.camera;
          const saved = { position: cam.position.clone(), target: cam.target.clone() };
          const moved = view !== 'current' || z !== 'none';
          try {
            if (view !== 'current') cam.setStandardView(view as StandardViewName, false);
            zoom(z);
            // Screenshots always use the light view (flat #f2f3f5 background, no overlay),
            // whatever the UI theme, so exported images don't change with it.
            const shot = withLightView(() => {
              this.viewport.renderNow();
              // Copy right after rendering, in the same task, while the drawing buffer is valid.
              const src = this.viewport.canvas;
              const scale = Math.min(1, width / src.width);
              const out = document.createElement('canvas');
              out.width = Math.max(1, Math.round(src.width * scale));
              out.height = Math.max(1, Math.round(src.height * scale));
              out.getContext('2d')!.drawImage(src, 0, 0, out.width, out.height);
              return { url: out.toDataURL('image/png'), width: out.width, height: out.height };
            });
            return { base64: shot.url.slice(shot.url.indexOf(',') + 1), width: shot.width, height: shot.height };
          } finally {
            if (moved) {
              cam.lookAt(saved.position, saved.target);
              this.viewport.renderNow();
            }
          }
        },
        setView: ({ view, projection, zoom: z }) => {
          if (projection) this.camera.setProjection(projection);
          if (view) this.camera.setStandardView(view, false);
          zoom(z);
        },
      },
    };
  }

  /** A standard view, turned around the selection (or the model) so it stays in sight. */
  setView(view: StandardView): void {
    const box = this.selectionBox() ?? this.modelBox();
    this.camera.setStandardView(view, true, box?.getBoundingSphere(new THREE.Sphere()));
  }

  eraseSelection(): void {
    if (this.selection.isEmpty) return;
    const { faces, edges, instances } = this.selection;
    this.tools.cancel();
    // Hidden groups/components are kept (hidden = not there); locked ones make this throw.
    this.model.transact('Erase', (m) => eraseItems(m, { faces, edges, instances }));
    this.selection.clear();
  }

  deleteGuides(): void {
    this.model.transact(
      'Delete Guides',
      (_m, model) => {
        model.mesh.guides.clear();
        for (const d of model.definitions.values()) d.mesh.guides.clear();
      },
      { scope: 'all' },
    );
  }

  selectAll(): void {
    const m = this.model.active;
    this.selection.set([...m.faces.values(), ...[...m.edges.values()].filter((e) => !e.hidden), ...[...m.instances.values()].filter((i) => !i.hidden)]);
  }

  undo(): void {
    this.tools.cancel(); // an operation in progress is abandoned first, like SketchUp
    const name = this.model.undo();
    this.statusBar.setHint(name ? `Undo ${name}` : 'Nothing to undo');
  }

  redo(): void {
    this.tools.cancel();
    const name = this.model.redo();
    this.statusBar.setHint(name ? `Redo ${name}` : 'Nothing to redo');
  }

  private toolbarItems(): ToolbarItem[] {
    const view = (label: string, view: StandardView): MenuItem => ({ label, run: () => this.setView(view) });
    const cameraMenu = new Menu('Camera', [
      view('Iso', 'iso'),
      view('Top', 'top'),
      view('Bottom', 'bottom'),
      view('Front', 'front'),
      view('Back', 'back'),
      view('Left', 'left'),
      view('Right', 'right'),
      { separator: true },
      {
        label: 'Parallel Projection',
        run: () => this.camera.setProjection('parallel'),
        checked: () => this.camera.projection === 'parallel',
      },
      {
        label: 'Perspective',
        run: () => this.camera.setProjection('perspective'),
        checked: () => this.camera.projection === 'perspective',
      },
      { separator: true },
      { label: 'Zoom Extents', shortcut: 'Shift+Z', run: () => this.zoomExtents() },
      { label: 'Zoom Selection', shortcut: 'Shift+F', run: () => this.zoomSelection() },
      { label: 'Reset View (Iso, Whole Model)', shortcut: 'Home', run: () => this.resetView() },
      { separator: true },
      ...(['auto', 'selection', 'cursor', 'model'] as OrbitAround[]).map(
        (rule): MenuItem => ({
          label: `Orbit Around: ${ORBIT_AROUND_LABELS[rule]}`,
          run: () => this.viewport.navigator.setOrbitAround(rule),
          checked: () => this.viewport.navigator.settings.orbitAround === rule,
        }),
      ),
      {
        label: 'Show Pivot Marker',
        run: () => this.viewport.navigator.setShowPivot(!this.viewport.navigator.settings.showPivot),
        checked: () => this.viewport.navigator.settings.showPivot,
      },
    ]);
    const editMenu = new Menu(
      'Edit',
      [
        { label: 'Undo', shortcut: 'Ctrl+Z', run: () => this.undo() },
        { label: 'Redo', shortcut: 'Ctrl+Y', run: () => this.redo() },
        { separator: true },
        { label: 'Cut', shortcut: 'Ctrl+X', run: () => this.clipboard.copy(true) },
        { label: 'Copy', shortcut: 'Ctrl+C', run: () => this.clipboard.copy() },
        { label: 'Paste', shortcut: 'Ctrl+V', run: () => void this.clipboard.paste(false) },
        { label: 'Paste in Place', shortcut: 'Ctrl+Shift+V', run: () => void this.clipboard.paste(true) },
        { label: 'Paste as Unique', run: () => void this.clipboard.paste(false, true) },
        { label: 'Delete', shortcut: 'Delete', run: () => this.eraseSelection() },
        { separator: true },
        { label: 'Select All', shortcut: 'Ctrl+A', run: () => this.selectAll() },
        { label: 'Select None', shortcut: 'Ctrl+Shift+A', run: () => this.selection.clear() },
        { separator: true },
        { label: 'Delete Guides', run: () => this.deleteGuides() },
        { separator: true },
        { label: 'Make Group', shortcut: 'Ctrl+G', run: () => this.makeGroup('group') },
        { label: 'Make Component', shortcut: 'G', run: () => this.makeGroup('component') },
        { label: 'Explode', run: () => this.explodeSelection() },
        { label: 'Make Unique', run: () => this.makeUniqueSelection() },
        { separator: true },
        { label: 'Flip Along Red', shortcut: 'Alt+X', run: () => this.flipSelection('x', 'world') },
        { label: 'Flip Along Green', shortcut: 'Alt+Y', run: () => this.flipSelection('y', 'world') },
        { label: 'Flip Along Blue', shortcut: 'Alt+Z', run: () => this.flipSelection('z', 'world') },
        { label: "Flip Along Group's Red", shortcut: 'Alt+Shift+X', run: () => this.flipSelection('x', 'own') },
        { label: "Flip Along Group's Green", shortcut: 'Alt+Shift+Y', run: () => this.flipSelection('y', 'own') },
        { label: "Flip Along Group's Blue", shortcut: 'Alt+Shift+Z', run: () => this.flipSelection('z', 'own') },
        { label: 'Close Group', shortcut: 'Esc', run: () => this.model.exit() },
        { separator: true },
        { label: 'Intersect Faces with Model', run: () => this.intersect('model') },
        { label: 'Intersect Faces with Selection', run: () => this.intersect('selection') },
        { label: 'Intersect Faces with Context', run: () => this.intersect('context') },
      ],
      'left',
    );
    const toolsMenu = new Menu(
      'Tools',
      [
        { label: 'Follow Me', shortcut: 'W', run: () => this.tools.activate('followme') },
        { label: 'Mirror', shortcut: 'Shift+M', run: () => this.tools.activate('mirror') },
        { label: 'Colours (Paint Bucket)', shortcut: 'Shift+B', run: () => this.tools.activate('paint') },
        { label: 'Paint Selection', run: () => this.paintSelection() },
        { label: 'Fillet (round edges)', shortcut: 'K', run: () => this.tools.activate('fillet') },
        { label: 'Chamfer (bevel edges)', shortcut: 'Shift+K', run: () => this.tools.activate('chamfer') },
        { label: 'Thread (ISO metric)', shortcut: 'J', run: () => this.tools.activate('thread') },
        { label: 'Thread Options…', run: () => void this.threadOptions() },
        { separator: true },
        { label: 'Union', shortcut: 'U', run: () => this.tools.activate('union') },
        { label: 'Subtract', shortcut: 'B', run: () => this.tools.activate('subtract') },
        { label: 'Intersect', shortcut: 'I', run: () => this.tools.activate('intersect') },
        { label: 'Trim', run: () => this.tools.activate('trim') },
        { label: 'Split', run: () => this.tools.activate('split') },
        { label: 'Outer Shell', run: () => this.tools.activate('outershell') },
        { separator: true },
        {
          label: 'Keep Originals (Ctrl in tool)',
          run: () => (solidOptions.keepOriginals = !solidOptions.keepOriginals),
          checked: () => solidOptions.keepOriginals,
        },
        { separator: true },
        { label: 'Solid Inspector…', run: () => void this.inspector.open() },
      ],
      'left',
    );
    const printMenu = new Menu(
      'Print',
      [
        { label: 'Offset Faces (fit tolerance)', run: () => this.tools.activate('offsetfaces') },
        { label: 'Offset Solid…', run: () => void this.print.offsetSolid() },
        { label: 'Shell / Hollow…', run: () => void this.print.shell() },
        { separator: true },
        { label: 'Wall Thickness Check…', run: () => void this.print.wallCheck() },
        { label: 'Overhang Check…', run: () => void this.print.overhangCheck() },
        { label: 'Clear Print Overlays', run: () => this.print.clear() },
      ],
      'left',
    );
    const windowMenu = new Menu(
      'Window',
      [
        { label: 'Outliner', run: () => this.outliner.setOpen(!this.outliner.isOpen), checked: () => this.outliner.isOpen },
        { label: 'Rename Group/Component', shortcut: 'F2', run: () => this.outliner.renameCurrent() },
        { separator: true },
        { label: 'Dock Outliner Left', run: () => this.outliner.setSide('left'), checked: () => this.outliner.side === 'left' },
        { label: 'Dock Outliner Right', run: () => this.outliner.setSide('right'), checked: () => this.outliner.side === 'right' },
        { separator: true },
        ...(['dark', 'light', 'auto'] as ThemeChoice[]).map(
          (choice): MenuItem => ({
            label: `Theme: ${themeLabel(choice)}${choice === 'auto' ? ' (follow system)' : ''}`,
            ...(choice === 'dark' ? { shortcut: THEME_SHORTCUT } : {}),
            run: () => this.theme.set(choice),
            checked: () => this.theme.choice === choice,
          }),
        ),
      ],
      'left',
    );
    const fileMenu = new Menu(
      'File',
      [
        { label: 'New', run: () => this.document.newDocument() },
        { label: 'Open…', shortcut: 'Ctrl+O', run: () => void this.document.open() },
        { separator: true },
        { label: 'Save', shortcut: 'Ctrl+S', run: () => void this.document.save() },
        { label: 'Save As…', shortcut: 'Ctrl+Shift+S', run: () => void this.document.saveAs() },
        { separator: true },
        { label: 'Import STL…', run: () => void this.stl.importStl() },
        { label: 'Export STL…', shortcut: 'Ctrl+E', run: () => void this.stl.exportStl() },
        { label: 'Import 3MF…', run: () => void this.stl.import3mf() },
        { label: 'Export 3MF…', run: () => void this.stl.export3mf() },
      ],
      'left',
    );
    return [
      { type: 'menu', menu: fileMenu },
      { type: 'menu', menu: editMenu },
      { type: 'menu', menu: toolsMenu },
      { type: 'menu', menu: printMenu },
      { type: 'menu', menu: windowMenu },
      ...(this.agent ? [{ type: 'menu' as const, menu: new Menu('Agent', this.agent.menuItems(), 'left') }] : []),
      { type: 'separator' },
      { type: 'tool', id: 'select' },
      { type: 'tool', id: 'eraser' },
      { type: 'separator' },
      { type: 'tool', id: 'line' },
      { type: 'tool', id: 'arc' },
      { type: 'tool', id: 'arc3' },
      { type: 'tool', id: 'pie' },
      { type: 'tool', id: 'rectangle' },
      { type: 'tool', id: 'circle' },
      { type: 'tool', id: 'polygon' },
      { type: 'separator' },
      { type: 'tool', id: 'pushpull' },
      { type: 'tool', id: 'followme' },
      { type: 'tool', id: 'fillet' },
      { type: 'tool', id: 'chamfer' },
      { type: 'tool', id: 'thread' },
      { type: 'tool', id: 'offset' },
      { type: 'separator' },
      { type: 'tool', id: 'move' },
      { type: 'tool', id: 'rotate' },
      { type: 'tool', id: 'scale' },
      { type: 'tool', id: 'mirror' },
      { type: 'tool', id: 'paint' },
      { type: 'separator' },
      { type: 'tool', id: 'tape' },
      { type: 'tool', id: 'protractor' },
      { type: 'spacer' },
      { type: 'tool', id: 'orbit' },
      { type: 'tool', id: 'pan' },
      { type: 'tool', id: 'zoom' },
      { type: 'command', label: 'Zoom Extents', title: 'Zoom Extents (Shift+Z)', run: () => this.zoomExtents() },
      { type: 'command', label: 'Zoom Selection', title: 'Zoom Selection (Shift+F): frame what is selected', run: () => this.zoomSelection() },
      { type: 'separator' },
      { type: 'menu', menu: cameraMenu },
      { type: 'element', element: themeButton(this.theme) },
    ];
  }

  private cycleTheme(): void {
    this.theme.cycle();
    const choice = this.theme.choice;
    this.statusBar.setHint(`Theme: ${choice === 'auto' ? `Auto (following the system: ${themeLabel(this.theme.theme)})` : themeLabel(choice)}.`);
  }

  private enterMeasurement(text: string): void {
    if (!this.tools.enterMeasurement(text)) this.statusBar.setHint(`${this.tools.active?.name ?? 'This tool'} doesn't take measurements.`);
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (isEditable(e.target)) return; // the Measurements box handles its own keys
    if (this.tools.keyDown(e)) {
      e.preventDefault();
      return;
    }
    // Ctrl+C / X / V (Shift+V in place): no preventDefault, the browser's copy/paste event does the work.
    if (this.clipboard.keyDown(e)) return;
    if (e.key === 'Escape') {
      this.tools.cancel();
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey && MEASUREMENT_START.test(e.key)) {
      // Focus moves before the key's default action, so the character lands in the box.
      this.statusBar.startTyping();
      return;
    }
    const action = this.shortcuts[shortcutName(e)];
    if (action) {
      e.preventDefault();
      if (!e.repeat) action();
    }
  };
}

/** "Ctrl+Shift+Z"-style name for a key event. */
function shortcutName(e: KeyboardEvent): string {
  const key = e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${key}`;
}

function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement;
}

function byId(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node;
}
