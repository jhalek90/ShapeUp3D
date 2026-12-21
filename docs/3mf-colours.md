# Colours in 3MF

ShapeUp3d colours are palette materials (`src/core/materials.ts`): 32 colours × matte/satin,
stored by id (`"red"`, `"red:satin"`) on faces and on group/component instances.
File → Export 3MF… writes them into the 3MF; File → Import 3MF… reads them back.
Code: `src/io/threemf.ts` (writer, parser, import), `src/io/zip.ts` (zip),
`src/io/materialsForExport.ts` (the model as coloured triangle meshes), UI in
`src/app/StlController.ts`.

**STL export ignores colours** (STL has no standard colour field) and STL import brings none.

## What `materialsForExport` returns

- `materials`: only the materials in use, in palette order: `{ index, id, name, displayColor, finish }`.
  `displayColor` is `#RRGGBBFF` (sRGB + alpha, 3MF's format). Satin gets a name suffix,
  `"Red (satin)"`, because 3MF materials have no finish attribute.
- `objects`: one per top-level group/component instance (nested groups included) plus one
  for loose top-level faces: `{ name, instanceId?, part?, vertices, triangles, triangleMaterial }`.
  With `parts: true` (what the 3MF export uses) every placed mesh is its own object and
  `part` is its group's name; objects with the same `instanceId` form one body.
  Vertices are world millimetres, welded; triangles wind counter-clockwise seen from
  outside (mirrored instances are already reversed), so build items need no transform.
- `triangleMaterial[t]` is an index into `materials`, or `-1` for an unpainted face. With
  `options.defaultColor` unpainted faces get a `"Default"` entry instead.
  `options.instances` / `includeLoose` / `faceIds` export only part of the model;
  `skipInstance` leaves out instances with their contents (hidden ones).
- Which colour a face gets: its own material, else the innermost painted group/component
  around it, else the default (rules in `materials.ts`). Booleans, fillets, threads etc.
  already rebuilt the faces with the right colours, so the exporter does nothing special.

## What the exporter writes

An OPC zip: `[Content_Types].xml`, `_rels/.rels` (start part) and `3D/3dmodel.model`,
`unit="millimeter"`. Entries are deflated with the platform's `CompressionStream`
(`deflate-raw`); no zip library.

```xml
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
       xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">
  <metadata name="Title">bracket</metadata>
  <metadata name="Application">ShapeUp3d</metadata>
  <resources>
    <basematerials id="1">                                  <!-- names; not referenced -->
      <base name="Default" displaycolor="#F4F4F2FF"/>
      <base name="Red" displaycolor="#D32F2FFF"/>
      <base name="Blue (satin)" displaycolor="#1E63C8FF"/>
    </basematerials>
    <m:colorgroup id="2">                                   <!-- same entries, same order -->
      <m:color color="#F4F4F2FF"/><m:color color="#D32F2FFF"/><m:color color="#1E63C8FF"/>
    </m:colorgroup>
    <object id="3" type="model" name="Outer" pid="2" pindex="1">   <!-- main colour: Red -->
      <mesh>
        <vertices><vertex x="0" y="0" z="0"/>…</vertices>
        <triangles>
          <triangle v1="0" v2="1" v3="2"/>                  <!-- object colour -->
          <triangle v1="0" v2="2" v3="3" pid="2" p1="2"/>   <!-- Blue (satin) -->
        </triangles>
      </mesh>
    </object>
    <object id="4" type="model" name="Knob" pid="2" pindex="0">…</object>
    <object id="5" type="model" name="Bracket">             <!-- a body with nested groups -->
      <components><component objectid="3"/><component objectid="4"/></components>
    </object>
  </resources>
  <build><item objectid="5"/></build>
</model>
```

- **One object per top-level group/component**, named after it. A body containing nested
  groups becomes a components object with one mesh object per nested mesh, so each closed
  mesh stays a clean solid even where parts touch or overlap (no union is done). Loose
  top-level faces are one object, "Model".
- **Triangles** are each face's own triangulation, welded per mesh: the same triangles the
  boolean tools hand to Manifold. Unit tests check every exported part has in-range,
  distinct indices, no zero-area triangles, every edge used once each way (closed, no
  T-junctions) and that Manifold accepts it with the same volume. Coordinates have at most
  6 decimals. Open (non-watertight) parts are still exported; the dialog lists them first.
- **Colours**: the object's `pid`/`pindex` is its most-used colour; only triangles that
  differ get `pid` + `p1`. By default the triangles point at the **`m:colorgroup`** (Materials
  extension); the **`basematerials`** group beside it carries the names ("Red (satin)") and
  is what our own importer uses to tell matte from satin. The export dialog's "Colours as:
  Base materials" option points the triangles at the named `basematerials` instead (3MF
  core only, no extension namespace).
- **Unpainted faces**: if anything in the export is painted, unpainted faces get "Default"
  (`#F4F4F2`, the viewport's face colour). A model with no paint gets no materials at all.
- **Hidden / locked**: instances with a `hidden` flag are left out with their contents
  (the flag comes with the outliner; nothing sets it before that). Locked parts are
  exported: locking stops editing, not printing.
- **Scope**: whole model, or Selection only (selected groups/components and selected loose
  faces; while a group is open, the top-level body being edited).
- Matte and satin of the same colour have the same `displaycolor`, so a slicer that maps by
  colour puts them on one filament; only the names in `basematerials` tell them apart.

## Import (File → Import 3MF…)

`read3MF` reads the start part named in `_rels/.rels`; `parse3MFModel` is a small tag
scanner (not a DOM parser, so it runs in Node tests) that understands vertices, triangles,
object/triangle `pid`/`pindex`/`p1`, `basematerials`, `m:colorgroup`, components and build
items with transforms, and the model unit. Each build item becomes a group named after its
object; a multi-part item becomes a group with one nested group per part. Transforms,
units and mirrored placements are baked into the geometry (component sharing is not
recreated). Colours: an exact name + colour match of our own palette entries, else the
nearest palette colour (matte); the status line says how many were approximated.
Ignored: textures, composite/multi-property materials, slicer-specific painting
(`paint_color`, `slic3rpe:mmu_segmentation`), production-extension external parts.

## What slicers read

Checked locally (2026-12-21) with **Bambu Studio 2.04.00.70's command line**
(`bambu-studio.exe --info file.3mf`, `--export-3mf`):

- Geometry: a six-colour 20 mm box reports `manifold = yes`, 12 facets, volume 8000; a
  two-part body reports `number_of_parts = 2`, manifold, the right volume.
- Colours: its importer logs `process group colors, size 1` for a file with an
  `m:colorgroup` and `size 0` for `basematerials` only, which is why the colour group is
  the default. In command-line mode it does not turn them into filament painting (its
  re-exported 3MF has no `paint_color`). Whether the **Bambu Studio / OrcaSlicer GUI** then
  offers its colour mapping and paints the faces is **unverified**: open an exported file
  in the app to check.
- **PrusaSlicer** (not installed here): best knowledge is that it reads only its own
  colour data (`slic3rpe:mmu_segmentation` + `Metadata/Slic3r_PE_model.config`) and loads
  the geometry without colours. Unverified.
- **Cura** (installed, not scripted): unverified.

Slicer-native painting (unverified encodings, a possible later option): Bambu/Orca store
per-triangle `paint_color` and PrusaSlicer `slic3rpe:mmu_segmentation`, a hex-encoded
triangle subdivision tree; for an unsubdivided triangle the string is reported to be one
nibble (`"4"` = filament 1, `"8"` = filament 2, `"0C"`, `"1C"`, … for 3, 4, …), plus
filament ids per object in `Metadata/model_settings.config`. Writing those would make
painted parts open ready to slice, but needs a real slicer test per encoding.

Fallback every slicer handles: paint whole groups one colour and assign each object/part
to a filament by hand.
