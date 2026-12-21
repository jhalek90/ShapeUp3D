# Colours in 3MF (plan for the exporter)

ShapeUp3d colours are palette materials (`src/core/materials.ts`): 32 colours × matte/satin,
stored by id (`"red"`, `"red:satin"`) on faces and on group/component instances. This note
says how they are meant to go into a 3MF file. The exporter itself is a later task; the data
it needs already comes from `materialsForExport(model, options)` in
`src/io/materialsForExport.ts`.

**STL export ignores colours** (STL has no standard colour field) and STL import brings none.

## What `materialsForExport` returns

- `materials`: only the materials in use, in palette order: `{ index, id, name, displayColor, finish }`.
  `displayColor` is `#RRGGBBFF` (sRGB + alpha, 3MF's format). Satin gets a name suffix,
  `"Red (satin)"`, because 3MF base materials have no finish attribute.
- `objects`: one per top-level group/component instance (nested groups included) plus one
  for loose top-level faces: `{ name, instanceId?, vertices, triangles, triangleMaterial }`.
  Vertices are world millimetres, welded; triangles wind counter-clockwise seen from
  outside (mirrored instances are already reversed), so build items need no transform.
- `triangleMaterial[t]` is an index into `materials`, or `-1` for an unpainted face. With
  `options.defaultColor` (e.g. `'#ffffff'`) unpainted faces get a `"Default"` entry instead,
  so every triangle has a material. `options.instances` exports only some top-level bodies.
- Which colour a face gets: its own material, else the innermost painted group/component
  around it, else the default (rules in `materials.ts`). Booleans, fillets, threads etc.
  already rebuilt the faces with the right colours, so the exporter does nothing special.

## Mapping to the 3MF Materials and Properties extension

Namespace `http://schemas.microsoft.com/3dmanufacturing/material/2015/02` (prefix `m`),
model `unit="millimeter"`:

```xml
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
       xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">
  <resources>
    <m:basematerials id="1">
      <m:base name="Default" displaycolor="#FFFFFFFF"/>   <!-- materials[0] -->
      <m:base name="Red" displaycolor="#D32F2FFF"/>        <!-- materials[1] -->
      <m:base name="Blue (satin)" displaycolor="#1E63C8FF"/>
    </m:basematerials>
    <object id="2" type="model" name="Group 1" pid="1" pindex="0">
      <mesh>
        <vertices><vertex x="0" y="0" z="0"/>…</vertices>
        <triangles>
          <triangle v1="0" v2="1" v3="2"/>                 <!-- default: object pid/pindex -->
          <triangle v1="0" v2="2" v3="3" pid="1" p1="1"/>  <!-- painted: materials[1] -->
        </triangles>
      </mesh>
    </object>
  </resources>
  <build><item objectid="2"/></build>
</model>
```

- One `<m:basematerials>` group for the whole file; `<m:base>` order = `materials` order, so
  `p1` / `pindex` = `ExportMaterial.index`.
- Object-level `pid`/`pindex` give the default for triangles without their own; painted
  triangles get `pid` + `p1` (only `p1`: the triangle is one colour, no per-vertex `p2`/`p3`).
  Simplest and safest: call with `defaultColor` and always set the object's `pid`/`pindex`
  (the most-used index), writing `pid`/`p1` only on triangles that differ from it.
- `<m:colorgroup>` (`<m:color color="#…">`) is the alternative for pure display colours;
  basematerials fits better because each colour is a filament ("material") choice.
- A body made of several nested groups is written as one object. If nested groups touch
  or overlap, that object isn't a single clean manifold; the exporter may need to union
  them (Manifold) or write one object per nested mesh under a components object.

## What slicers read (unverified: needs a real slicer test)

Nothing here has been tried with real files yet. Best current knowledge:

- **PrusaSlicer**: reads geometry from any 3MF; for colours it uses its own data, a per-
  triangle `slic3rpe:mmu_segmentation` attribute (MMU painting, a hex-encoded triangle
  subdivision tree) plus extruder assignments in `Metadata/Slic3r_PE_model.config`.
  Whether it maps plain `basematerials` colours to extruders on import: unverified.
- **Bambu Studio / OrcaSlicer**: store multi-colour painting as a per-triangle `paint_color`
  attribute (same encoding idea as Prusa's) and filament ids per object/volume in
  `Metadata/model_settings.config`. Bambu Studio is reported to offer colour mapping when
  importing colour 3MF/OBJ files; whether it reads `basematerials` or only `colorgroup`:
  unverified.
- For an unsubdivided triangle the paint string is reported to be the state as one nibble
  (`"4"` = filament 1, `"8"` = filament 2, `"0C"`, `"1C"`, … for 3, 4, …): taken from the
  slicers' TriangleSelector serialisation, unverified. An exporter option could write
  these attributes alongside `pid`/`p1` so painted parts open ready to slice.
- Fallback that every slicer handles: one object (or one part of an assembly) per colour,
  which the user assigns to filaments by hand. Costs welding along colour borders.

To verify: export a box with six coloured faces and a two-colour boolean part; open each in
PrusaSlicer, Bambu Studio and OrcaSlicer; record whether colours show, whether they map to
filaments/extruders, and whether satin vs matte (same colour, different name) stays distinct.
