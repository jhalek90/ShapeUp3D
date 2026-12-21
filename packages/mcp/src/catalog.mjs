// The tools ShapeUp3d offers to agents: names, descriptions and JSON input schemas.
// The MCP server lists these; the app (src/agent/handlers.ts) implements one handler
// per name and a test checks the two stay in step. `access` says which Agent access
// mode allows the tool: 'read' tools work in Read only and Read + edit, 'edit' tools
// only in Read + edit. All lengths are millimetres, angles degrees.

const point = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: '[x, y, z] in mm' };
const ids = (what) => ({ type: 'array', items: { type: 'integer' }, maxItems: 5000, description: `${what} ids` });
const targets = {
  type: 'object',
  description:
    'What to act on, by id in the current edit context (see get_status). Omit to use the current selection.',
  properties: { faces: ids('Face'), edges: ids('Edge'), groups: ids('Group/component instance') },
  additionalProperties: false,
};
const plane = {
  description:
    "Drawing plane: 'xy' (ground-parallel, at the point's z), 'xz' or 'yz' (through the given point), or { face: id } to draw on a face.",
  anyOf: [
    { type: 'string', enum: ['xy', 'xz', 'yz'] },
    { type: 'object', properties: { face: { type: 'integer' } }, required: ['face'], additionalProperties: false },
  ],
};
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

/** @type {{ name: string; access: 'read' | 'edit'; description: string; inputSchema: object }[]} */
export const TOOLS = [
  // ---- Read ---------------------------------------------------------------------------
  {
    name: 'get_status',
    access: 'read',
    description:
      'App state: app version, whether the app is connected, the Agent access mode, file name, unsaved flag, display units, the active edit context (path of open groups), undo/redo names, and the active tool. Call this first.',
    inputSchema: obj(),
  },
  {
    name: 'get_model_summary',
    access: 'read',
    description:
      'Overview of the model: vertex/edge/face counts (top level and in total), the tree of groups/components (instance id, name, kind, definition id, transform, instance material, world bounds, watertight yes/no, volume in mm³), loose top-level geometry, guides, and `materials`: the colours in use (material id, painted face count, painted instance count).',
    inputSchema: obj({ max_nodes: { type: 'integer', minimum: 1, maximum: 500, description: 'Most tree nodes to return (default 200).' } }),
  },
  {
    name: 'get_selection',
    access: 'read',
    description:
      'What the user has selected: faces (id, area mm², normal, centroid, vertex count, own material id or null), edges (id, length, endpoints), groups/components (id, name, kind, instance material, bounds), with counts and the combined bounds.',
    inputSchema: obj({ max_items: { type: 'integer', minimum: 1, maximum: 2000, description: 'Most entities per kind (default 200).' } }),
  },
  {
    name: 'get_geometry',
    access: 'read',
    description:
      "Mesh data, paged: vertices (id, [x,y,z] in world mm) and faces (id, normal, material id or null, loops as vertex-id lists: first loop outer, others holes) of the current edit context, or of one group/component (group_id). Faces with material null show `inherited_material` (from the painted group around them) or the default. 'truncated' with 'next_offset' means call again for more.",
    inputSchema: obj({
      group_id: { type: 'integer', description: 'A group/component instance in the current edit context; omit for the context itself.' },
      offset: { type: 'integer', minimum: 0, description: 'First face index (default 0).' },
      limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'Most faces to return (default 500).' },
      loose_edges: { type: 'boolean', description: 'Also list edges that belong to no face (default true).' },
    }),
  },
  {
    name: 'measure',
    access: 'read',
    description:
      'Distance and angle between two things: each is { point: [x,y,z] }, { vertex: id }, { edge: id } or { face: id }. With no arguments, measures between the two selected entities. Returns the shortest distance (mm), the angle between edges/face normals (degrees) where it applies, and the closest points.',
    inputSchema: obj({
      a: { type: 'object', description: '{ point } | { vertex } | { edge } | { face }' },
      b: { type: 'object', description: '{ point } | { vertex } | { edge } | { face }' },
    }),
  },
  {
    name: 'screenshot',
    access: 'read',
    description:
      "PNG picture of the viewport as the user sees it, or from a standard view (view: iso/top/bottom/front/back/left/right) zoomed to the extents or the selection. The user's camera is put back afterwards. Max 1280 px wide.",
    inputSchema: obj({
      view: { type: 'string', enum: ['current', 'iso', 'top', 'bottom', 'front', 'back', 'left', 'right'], description: 'Default current.' },
      zoom: { type: 'string', enum: ['none', 'extents', 'selection'], description: "Default 'extents' when a view is given, else 'none'." },
      width: { type: 'integer', minimum: 64, maximum: 1280, description: 'Image width in px (default 1024).' },
    }),
  },
  {
    name: 'get_printability',
    access: 'read',
    description:
      'Print report: for each part (loose geometry, each group/component) watertight yes/no, open/tangled/reversed edge counts and volume; overall bounds. Optional checks: wall (thinnest wall under wall_threshold mm) and overhang (support area and the best of 6 print orientations).',
    inputSchema: obj({
      checks: { type: 'array', items: { type: 'string', enum: ['wall', 'overhang'] }, description: 'Extra (slower) checks to run.' },
      wall_threshold: { type: 'number', minimum: 0.1, maximum: 50, description: 'Wall check threshold in mm (default 1.2).' },
      overhang_angle: { type: 'number', minimum: 1, maximum: 89, description: 'Overhang angle from vertical in degrees (default 45).' },
    }),
  },
  {
    name: 'export_stl',
    access: 'read',
    description:
      "STL export report for the whole model or the selection: triangle count, bounds, volume, watertight parts. With save: true the binary STL is written to the repo's out/ folder (file name sanitised; never anywhere else).",
    inputSchema: obj({
      selection_only: { type: 'boolean', description: 'Only the selected groups/faces (default false).' },
      save: { type: 'boolean', description: 'Write out/<file_name>.stl (default false).' },
      file_name: { type: 'string', maxLength: 64, description: 'Base name, letters/digits/-/_ only (default "model").' },
    }),
  },

  // ---- Edit (each is one undo step named "Agent: <tool>") --------------------------------
  {
    name: 'list_palette',
    access: 'read',
    description:
      'The colour palette for paint: 32 colours (id, name, sRGB hex), the finishes (matte, satin), how material ids are formed ("red" = matte red, "red:satin"), and the rules for which colour a face shows.',
    inputSchema: obj(),
  },
  {
    name: 'list_outliner',
    access: 'read',
    description:
      'The Outliner: the tree of groups and components, hidden ones included. Each node has `path` (instance ids from the top level down: use it with rename, make_unique and set_visibility), id, label, kind, definition id, definition_name (shared by every copy of a component), instance_name, instance_count (copies of the definition in the model), hidden, locked, material, open (being edited) and children.',
    inputSchema: obj(),
  },
  {
    name: 'select',
    access: 'edit',
    description: "Changes the user's selection (not an undo step): ids in the current edit context, 'all', 'none', or add/remove.",
    inputSchema: obj({
      mode: { type: 'string', enum: ['set', 'add', 'remove', 'all', 'none'], description: 'Default set.' },
      faces: ids('Face'),
      edges: ids('Edge'),
      groups: ids('Group/component instance'),
    }),
  },
  {
    name: 'edit_context',
    access: 'edit',
    description:
      'Opens a group/component for editing (enter: instance id in the current context) or closes it (exit, or top to close all). Ids of faces/edges are per context, so check get_status after changing it.',
    inputSchema: obj({ action: { type: 'string', enum: ['enter', 'exit', 'top'] }, group_id: { type: 'integer' } }, ['action']),
  },
  {
    name: 'draw_rectangle',
    access: 'edit',
    description:
      "Draws a rectangle (a face if it closes a loop) from corner, width along the plane's first axis (x for xy/xz, y for yz; a face's longest edge direction) and height along the second.",
    inputSchema: obj(
      { corner: point, width: { type: 'number' }, height: { type: 'number' }, plane },
      ['corner', 'width', 'height'],
    ),
  },
  {
    name: 'draw_circle',
    access: 'edit',
    description: 'Draws a circle (or a regular polygon with polygon: true) of radius around center, facing normal (an axis x/y/z, a vector, or { face: id }).',
    inputSchema: obj(
      {
        center: point,
        radius: { type: 'number', exclusiveMinimum: 0 },
        normal: { description: "'x' | 'y' | 'z' | [x,y,z] | { face: id } (default z)" },
        segments: { type: 'integer', minimum: 3, maximum: 360, description: 'Default 24 (polygon: 6).' },
        polygon: { type: 'boolean' },
      },
      ['center', 'radius'],
    ),
  },
  {
    name: 'draw_line',
    access: 'edit',
    description: 'Draws connected line segments through points (closed: back to the first). Closed coplanar loops become faces, as in the Line tool.',
    inputSchema: obj({ points: { type: 'array', items: point, minItems: 2, maxItems: 1000 }, closed: { type: 'boolean' } }, ['points']),
  },
  {
    name: 'draw_arc',
    access: 'edit',
    description: 'Draws an arc through three points (start, mid, end), or around center from start by angle degrees about normal (counter-clockwise).',
    inputSchema: obj({
      start: point,
      mid: point,
      end: point,
      center: point,
      angle: { type: 'number', description: 'Degrees, with center.' },
      normal: { description: "'x' | 'y' | 'z' | [x,y,z] (default z), with center." },
      segments: { type: 'integer', minimum: 2, maximum: 360, description: 'Default 12.' },
    }),
  },
  {
    name: 'push_pull',
    access: 'edit',
    description:
      'Push/Pull a face by distance mm along its normal (positive = the way the face points). Faces drawn on the ground (z = 0) face down, as in SketchUp, so pulling one up is a negative distance: check new_faces[].normal in the draw result. keep_base leaves the original face (Ctrl in the tool).',
    inputSchema: obj({ face: { type: 'integer' }, distance: { type: 'number' }, keep_base: { type: 'boolean' } }, ['face', 'distance']),
  },
  {
    name: 'move',
    access: 'edit',
    description:
      'Moves (or copies, copy: true) targets by vector mm, or by to − from to align features: from is a point on the targets (e.g. a corner), to is where it lands (e.g. another part\'s corner), both world mm. Loose geometry stretches connected faces, like the Move tool.',
    inputSchema: obj({ targets, vector: point, from: point, to: point, copy: { type: 'boolean' } }),
  },
  {
    name: 'rotate',
    access: 'edit',
    description: 'Rotates (or copies) targets by angle degrees about the axis through center (right-hand rule).',
    inputSchema: obj(
      { targets, center: point, axis: { description: "'x' | 'y' | 'z' | [x,y,z]" }, angle: { type: 'number' }, copy: { type: 'boolean' } },
      ['center', 'axis', 'angle'],
    ),
  },
  {
    name: 'scale',
    access: 'edit',
    description: 'Scales targets about anchor by factor (number, uniform) or [sx, sy, sz]. Negative factors mirror.',
    inputSchema: obj({ targets, anchor: point, factor: { description: 'number or [sx, sy, sz]' } }, ['anchor', 'factor']),
  },
  {
    name: 'mirror',
    access: 'edit',
    description:
      'Mirrors targets in the plane through point with normal (an axis x/y/z or a vector). copy: true keeps the originals; a mirrored half joins its original where they meet.',
    inputSchema: obj({ targets, point, normal: { description: "'x' | 'y' | 'z' | [x,y,z]" }, copy: { type: 'boolean' } }, ['point', 'normal']),
  },
  {
    name: 'flip',
    access: 'edit',
    description: "Flip Along: mirrors targets in place along an axis through their centre (frame 'own' uses a group's own axes).",
    inputSchema: obj({ targets, axis: { type: 'string', enum: ['x', 'y', 'z'] }, frame: { type: 'string', enum: ['world', 'own'] } }, ['axis']),
  },
  {
    name: 'make_group',
    access: 'edit',
    description: 'Makes a group (or component) from targets; returns the new instance id.',
    inputSchema: obj({ targets, kind: { type: 'string', enum: ['group', 'component'] }, name: { type: 'string', maxLength: 80 } }),
  },
  {
    name: 'explode',
    access: 'edit',
    description: 'Explodes groups/components back into loose geometry.',
    inputSchema: obj({ groups: ids('Group/component instance') }, ['groups']),
  },
  {
    name: 'rename',
    access: 'edit',
    description:
      'Renames a group/component given by path (from list_outliner) or group_id (current edit context). target "definition" (default) renames the definition, so every copy of a component shows the new name; "instance" names only this copy ("" clears it). Allowed on locked items. One undo step.',
    inputSchema: obj(
      {
        path: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 64, description: 'Instance ids from the top level down (from list_outliner).' },
        group_id: { type: 'integer' },
        name: { type: 'string', maxLength: 120 },
        target: { type: 'string', enum: ['definition', 'instance'] },
      },
      ['name'],
    ),
  },
  {
    name: 'make_unique',
    access: 'edit',
    description:
      'Make Unique: gives one copy of a component (path or group_id) its own copy of the definition, so editing it no longer changes the other copies. Returns the new definition id and name ("Name #2"); a definition used once is left alone. One undo step.',
    inputSchema: obj({ path: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 64, description: 'Instance ids from the top level down (from list_outliner).' }, group_id: { type: 'integer' } }),
  },
  {
    name: 'set_visibility',
    access: 'edit',
    description:
      'Shows/hides and locks/unlocks groups/components (path, paths, or group_id). Hidden ones are not drawn, snapped to, selected or exported; locked ones cannot be moved, erased, painted, exploded or opened, and edits that would change them are refused. Hiding or locking the open group closes it first. One undo step.',
    inputSchema: obj({
      path: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 64, description: 'Instance ids from the top level down (from list_outliner).' },
      paths: { type: 'array', items: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 64, description: 'Instance ids from the top level down (from list_outliner).' }, minItems: 1, maxItems: 500 },
      group_id: { type: 'integer' },
      visible: { type: 'boolean' },
      locked: { type: 'boolean' },
    }),
  },
  {
    name: 'boolean',
    access: 'edit',
    description:
      'Solid tools on watertight groups: union, subtract (the first group minus the others), intersect, trim (the first cuts the second), split, outer_shell. Returns the new group ids and volume.',
    inputSchema: obj(
      {
        op: { type: 'string', enum: ['union', 'subtract', 'intersect', 'trim', 'split', 'outer_shell'] },
        groups: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 64 },
        keep_originals: { type: 'boolean' },
      },
      ['op', 'groups'],
    ),
  },
  {
    name: 'fillet',
    access: 'edit',
    description:
      'Rounds (kind fillet) or bevels (kind chamfer) edges of a solid by size mm: edge ids, the edges of faces, or every sharp edge of a group (group).',
    inputSchema: obj(
      {
        kind: { type: 'string', enum: ['fillet', 'chamfer'] },
        size: { type: 'number', exclusiveMinimum: 0 },
        segments: { type: 'integer', minimum: 1, maximum: 64, description: 'Fillet arc segments (default 8).' },
        edges: ids('Edge'),
        faces: ids('Face'),
        group: { type: 'integer' },
      },
      ['size'],
    ),
  },
  {
    name: 'add_thread',
    access: 'edit',
    description:
      "Cuts a real helical ISO metric thread into a round hole (internal) or forms one on a round boss/rod (external), as one undo step 'Agent: Thread M10x1.5'. " +
      'Pick the wall by faces (any wall face) or a rim edge (the thread starts at that end), else the selection, else the only round hole/boss in the context. ' +
      'Internal threads re-bore the hole to the minor diameter (D − 1.0825·P) and cut the groove to the major; clearance (default 0.2 mm, radial) makes internal threads larger and external smaller so printed parts fit. ' +
      'Refused when the hole is shorter than 2 pitches or the wall around it is under 0.8 mm.',
    inputSchema: obj({
      faces: ids('Wall face'),
      edges: ids('Rim edge'),
      size: { type: 'string', description: "'M10' (coarse pitch), 'M10x1.25' (fine) or diameter x pitch like '7x1'. Default: the preset matching the hole/boss." },
      diameter: { type: 'number', exclusiveMinimum: 0, description: 'Nominal diameter mm (instead of size).' },
      pitch: { type: 'number', exclusiveMinimum: 0, description: 'Pitch mm (default the ISO coarse pitch).' },
      hand: { type: 'string', enum: ['right', 'left'], description: 'Default right.' },
      clearance: { type: 'number', minimum: 0, maximum: 2, description: 'Radial print clearance mm (default 0.2; 0 = nominal ISO sizes).' },
      length: { type: 'number', exclusiveMinimum: 0, description: 'Thread length from the start end, mm (default the full depth).' },
      start: { type: 'string', enum: ['auto', 'top', 'bottom'], description: 'Which end the thread starts at (default: an open end, the top one if both are).' },
      chamfer: { type: 'number', minimum: 0, description: '45° lead-in chamfer at the start, mm (default 0).' },
      chamfer_end: { type: 'number', minimum: 0, description: 'Chamfer where a full-length thread leaves the far open end, mm.' },
      runout: { type: 'number', minimum: 0, description: 'Fade the thread out over this length at a far end inside the material, mm.' },
      segments: { type: 'integer', minimum: 12, maximum: 96, description: 'Segments per turn (default 32).' },
    }),
  },
  {
    name: 'follow_me',
    access: 'edit',
    description:
      "Follow Me: sweeps a profile face along path edges, around a face's outline, or revolves it about an axis ({ point, dir, angle (default 360), segments (default 24) }). mode auto/add/cut.",
    inputSchema: obj(
      {
        profile_face: { type: 'integer' },
        path_edges: ids('Edge'),
        path_face: { type: 'integer' },
        axis: obj({ point, dir: point, angle: { type: 'number' }, segments: { type: 'integer', minimum: 3, maximum: 360 } }, ['point', 'dir']),
        mode: { type: 'string', enum: ['auto', 'add', 'cut'] },
      },
      ['profile_face'],
    ),
  },
  {
    name: 'erase',
    access: 'edit',
    description: 'Erases faces, edges (and the faces they bound) and groups.',
    inputSchema: obj({ targets }),
  },
  {
    name: 'copy_selection',
    access: 'read',
    description:
      "Copy (Ctrl+C): puts faces, edges and groups/components (targets, or the selection) on the app's clipboard, the same one the user pastes from with Ctrl+V. Loose geometry keeps its colours and soft/smooth edges; groups are copied deeply; components stay copies of the same definition. Hidden groups are left out. Not an undo step; allowed with read-only access. Returns what was copied and its low corner (clipboard_corner).",
    inputSchema: obj({ targets }),
  },
  {
    name: 'cut_selection',
    access: 'edit',
    description:
      "Cut (Ctrl+X): copy_selection, then erases the originals, as one undo step \"Agent: cut_selection\". Locked groups/components are refused; hidden ones are neither copied nor erased.",
    inputSchema: obj({ targets }),
  },
  {
    name: 'paste',
    access: 'edit',
    description:
      "Paste from the app's clipboard into the current edit context, as one undo step \"Agent: paste\". With no offset/at it pastes in place (same coordinates, Ctrl+Shift+V). offset moves the copy by a vector; at puts its low corner (min x, y, z, see clipboard_corner) at a point. Pasted component copies share the definition unless unique is true (each gets its own, like Make Unique). The pasted items become the selection. Refused inside a locked group, or when a component would end up inside itself.",
    inputSchema: obj({
      offset: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Move the copy by [x, y, z] mm from where it was copied.' },
      at: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: "Put the copy's low corner at [x, y, z] mm." },
      unique: { type: 'boolean', description: 'Give pasted component copies their own definitions. Default false.' },
    }),
  },
  {
    name: 'paint',
    access: 'edit',
    description:
      'Colours faces and groups/components (Paint Bucket). Faces get their own material (front side); a group/component gets an instance-level material that its unpainted faces show, while faces with their own material keep it. Inside an open component, painted faces are shared by every copy. Edges have no colour (edge targets are ignored). color is a palette colour name or id ("Sky Blue", "sky-blue", "red"), a material id ("red:satin"), or "default" to clear. See list_palette. One undo step "Agent: paint".',
    inputSchema: obj(
      {
        targets: {
          description: "Faces/groups by id in the current edit context, or 'selection' (also the default when omitted).",
          anyOf: [targets, { type: 'string', enum: ['selection'] }],
        },
        color: { type: 'string', description: 'Colour name or id, material id like "red:satin", or "default"/"none" to clear.' },
        finish: { type: 'string', enum: ['matte', 'satin'], description: 'Overrides the finish (default matte unless color ends in ":satin").' },
      },
      ['color'],
    ),
  },
  {
    name: 'set_view',
    access: 'edit',
    description: "Changes the user's camera: a standard view, projection, and/or zoom to extents or the selection.",
    inputSchema: obj({
      view: { type: 'string', enum: ['iso', 'top', 'bottom', 'front', 'back', 'left', 'right'] },
      projection: { type: 'string', enum: ['perspective', 'parallel'] },
      zoom: { type: 'string', enum: ['none', 'extents', 'selection'] },
    }),
  },
  { name: 'undo', access: 'edit', description: 'Undoes the last operation (the user\'s or an agent\'s).', inputSchema: obj() },
  { name: 'redo', access: 'edit', description: 'Redoes the last undone operation.', inputSchema: obj() },
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);
export const EDIT_TOOLS = new Set(TOOLS.filter((t) => t.access === 'edit').map((t) => t.name));
