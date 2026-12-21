# Camera: pivot rules, safety net, controls

Why orbiting used to "lose" the part, what changed, and the rules the camera follows now.
Code: `src/viewport/CameraController.ts` (pure maths), `pivot.ts` (pivot rules, pure),
`Navigator.ts` (mouse glue, pivot marker, find-model hint), `ViewCube.ts`.
Tests: `CameraController.test.ts`, `pivot.test.ts` (Node).

## How the pivot was chosen before (measured)

Every orbit, pan and zoom used `Viewport.pick()`: the model geometry under the cursor; else
the **ground plane** if it hit it in front of the camera and closer than **50 × the focus
distance**; else a point on the cursor ray at the **focus distance** (empty space).
The focus distance was the camera's "target depth", scaled blindly by every zoom.

Numbers from a scratch test against the old code: a 20 mm cube at (20, 30), 1200 × 800 view,
the app's start-up camera (498 mm from its target).

| Case | What happened |
|---|---|
| Cursor over the ground toward the horizon | the pivot lands 440 to 880 mm from the cube (up to 50 × the focus distance) |
| Orbit 150 px sideways with that pivot | the cube moves from x = 507 to x = 1928: off screen |
| Orbit 100 px down with that pivot | the cube moves to y = 845: off the bottom |
| Orbit 200 px over empty sky (framed cube) | the pivot is a point in the air 86 mm off; the cube ends at x = 1569 |
| 3 wheel notches toward the horizon | the camera flies 45 % of the way to a ground point 731 mm away and the cube ends up **behind the camera** |
| 5 notches toward far ground, then Top view | the focus point is now in empty space, so Top view looks at nothing (cube at y = 3363) |
| 20 notches out over the sky | the camera is 7.8 m away and the cube is 3 px wide |
| Pan 200 px grabbing near-horizon ground | the cube moves 447 px (pan overshoot: the far grab point follows the cursor, the nearer cube moves faster) |
| Fast orbit | 1.25π per viewport height: a 400 px flick in an 800 px window turned 112°, a different angle in every window size |
| Clipping | framed parts from 5 mm to 5 m were not clipped. But after zooms toward close points the focus distance could drift to 100+ m while the part sat millimetres away, and the near plane (tied to that distance) then clipped the part (found by the stress test) |

So the part got lost through **far or empty pivots**, **zoom toward the horizon**, **far grab
points**, and a **drifting focus point** that later views and the near plane relied on.

## The rules now

### Pivot (orbit)

Setting **Camera → Orbit Around** (remembered in localStorage):

- **Auto** (default): the centre of the selection's bounding box while that centre is on
  screen; else the geometry point under the cursor; else the model centre.
- **Selection**: always the selection's centre (model centre when nothing is selected).
- **Cursor**: the geometry point under the cursor, else the model centre.
- **Model Centre**: the centre of the bounding box of all geometry.

In every rule:
- Ground counts only **right next to the model** (within half its size, at least 10 mm), and
  is moved onto the model's bounding box (its nearest point). Far ground and empty sky are
  never pivots: they fall back to the model centre.
- If the model centre is off screen (zoomed into a corner of a big part), the pivot is the
  visible point of the model's box nearest the line of sight. So the pivot is always on the
  model and, whenever possible, on screen. Orbit keeps the pivot still on screen, so the
  model can't swing away.
- A pivot set by hand wins: **Alt + middle-click** (then drag to orbit around it) or
  **double-click the wheel** (also centres the view on it) on geometry. It stays until the
  selection changes, Zoom Extents or Home. The same click on empty space clears it.
- The pivot is **locked for the whole drag**: chosen on mouse-down, never re-picked.
- An empty model keeps the old behaviour (ground or focus point); there's nothing to lose.

While orbiting, an orange **pivot marker** (ring, ticks, dot) shows the pivot. It appears
as soon as the middle button is down and fades after release. The status bar says
"Orbiting around the selection / the point under the cursor / the model centre / the pivot
you set". You can turn the marker off with Camera → Show Pivot Marker.

### Zoom

- The wheel zooms toward the **geometry under the cursor** (SketchUp's zoom to cursor).
- Over empty space or far ground it zooms toward the **pivot rule's point**, so it heads for the
  model, never the horizon.
- It never passes the point it zooms toward, so the view can't flip.
- In perspective the focus distance becomes the depth of the point you zoomed toward, so it
  can't drift away from the model any more.
- **Zoom-out limit**: 40 × the model's radius (radius at least 10 mm, so a 5 mm part still lets
  you see the build plate) from the model centre. The last 40 % of the range eases out.

### Pan

- Grabs the point under the cursor if it's near the model, else the pivot point, so the model
  moves with the cursor (no overshoot from far ground).
- **Soft limit**: the model's bounding box keeps at least 48 px on screen. Pans meet
  resistance over the last 160 px, and panning back is never held up.

### Backstop for every move

`CameraController.guarded()` runs every orbit, pan and zoom step. If a step would leave less
of the model's box on screen than the limit (and less than before), it is cut back to the
largest part of the step that doesn't. With an on-screen pivot this never triggers. It
catches the rare case where no on-screen point of the model exists.

### Clipping

The near plane is never farther than half the distance to the model's bounding box, and the
focus distance follows zooms (see above). Unit tests zoom onto the corner of 5 mm, 50 mm,
500 mm and 5 m parts and check nothing is clipped.

### Finding the model

- **Shift+Z** Zoom Extents and **Shift+F** Zoom Selection (also a toolbar button and in the
  Camera menu) animate smoothly. SketchUp's F stays Offset.
- **Home**: the iso view, framing the whole model.
- **Standard views** (Camera menu or the view cube) turn around the selection or the model,
  keeping the zoom. If the model would then be lost, they frame it instead.
- **Find-model hint**: if the model is off screen, behind the camera, more than 60 × its radius
  away, smaller than 6 px or clipped for half a second, a small button appears in the
  bottom-left corner: "… Press Shift+Z (or click here) to find it." It doesn't block anything
  and hides as soon as the model is back. It ignores "centre off screen" while part of the
  model shows, because that's normal when zoomed into a detail and would nag.

### View cube

Top-right of the view: a cube with Top/Front/Right/… faces and an X/Y/Z triad (red, green,
blue). Click a face for that standard view (animated). Drag the cube to orbit around the
pivot rule's point. Only clicks on the cube itself are taken. `InputRouter` hit-tests the
cube's faces, so clicks right next to it still reach the active tool.

### Orbit feel

Fixed 0.005 rad (~0.29°) per pixel in any window size and at any distance. The horizon stays
level (Z up). Damping and touchpad bindings are not implemented.

## Tests

- `pivot.test.ts`: every rule (Auto/Selection/Cursor/Model, set pivot, far ground ignored,
  ground next to the part moved onto it, off-screen selection, off-screen model centre,
  empty model), zoom and grab points.
- `CameraController.test.ts`: orbit sensitivity independent of window size and distance;
  zoom-out limit and easing (both projections, also about a far point); pan limit in five
  directions with resistance and free return; every `lostReason`; standard views around a
  focus; Home; clipping from 5 mm to 5 m; view cube faces and hit-testing; and a **randomized
  stress test**: 400 random orbits (fast ones too), wheel zooms and pans per run, cursor at
  random screen points (hitting the part, the ground or nothing), 3 part sizes × 3 rules ×
  2 projections. After every step it checks that the model isn't lost, its box is on screen
  and the camera is within the far threshold. `STRESS_SEED=n` tries other sequences (16
  seeds checked).
- Headless browser (Edge, port 5199): draw a box, Home, middle-drag on the box (status and
  marker), a fast middle-drag from the sky (pivots on the model centre), 40 wheel notches out
  and 15 in over empty space, a 3000 px Shift+middle pan, a click on the cube's Top face, a
  click beside the cube (view unchanged), a drag on the cube, a deliberately lost view (hint
  shows, a click finds the model), and the setting surviving a reload.
