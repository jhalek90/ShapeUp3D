import { describe, expect, it } from 'vitest';
import { arcAround, arcFromBulge, arcPoints, arcThroughPoints, curveTangents, endTangent, tangentBulge, tangentCircleCenter, centerForRadius, circlePoints, drawCurve, offsetFace } from './curves';
import { newellNormal, Vec3 } from './math';
import { Mesh, type Face } from './Mesh';
import { drawPolyline, drawSegments } from './ops';
import { buildFromTriangles } from './importMesh';
import { Model } from './Model';
import { pushPull } from './pushpull';
import { modelTriangles } from './solid';
import { copyGeometry, transformVertices, translation } from './transform';
import { triangulateFace } from './triangulate';

const v = (x: number, y: number, z = 0) => new Vec3(x, y, z);
const rect = (x0: number, y0: number, x1: number, y1: number, z = 0) => [v(x0, y0, z), v(x1, y0, z), v(x1, y1, z), v(x0, y1, z)];

function area(f: Face): number {
  const a = (loop: { pos: Vec3 }[]) => newellNormal(loop.map((x) => x.pos)).length() / 2;
  return a(f.outer) - f.holes.reduce((s, h) => s + a(h), 0);
}

function volume(mesh: Mesh): number {
  let vol = 0;
  for (const f of mesh.faces.values()) for (const [a, b, c] of triangulateFace(f)) vol += a.dot(b.cross(c)) / 6;
  return vol;
}

const isClosed = (m: Mesh) => [...m.edges.values()].every((e) => e.faces.size === 2);
const polygonArea = (r: number, n: number) => (n * r * r * Math.sin((2 * Math.PI) / n)) / 2;

function circle(mesh: Mesh, center: Vec3, r: number, n = 24, normal = Vec3.Z) {
  return drawCurve(mesh, circlePoints(center, normal, r, n), true, { kind: 'circle', center, normal, radius: r }, { facing: Vec3.Z });
}

describe('curve geometry', () => {
  it('circle points are evenly spaced on the circle, starting on the red axis', () => {
    const pts = circlePoints(v(5, 5), Vec3.Z, 10, 24);
    expect(pts).toHaveLength(24);
    for (const p of pts) expect(p.distanceTo(v(5, 5))).toBeCloseTo(10);
    expect(pts[0]!.equals(v(15, 5))).toBe(true);
  });

  it('a 2-point arc with bulge half the chord is a semicircle', () => {
    const arc = arcFromBulge(v(0, 0), v(10, 0), 5, Vec3.Z)!;
    expect(arc.center.equals(v(5, 0))).toBe(true);
    expect(arc.radius).toBeCloseTo(5);
    expect(arc.sweep).toBeCloseTo(Math.PI);
    const pts = arcPoints(arc, 12);
    expect(pts).toHaveLength(13);
    expect(pts[6]!.equals(v(5, 5))).toBe(true); // through the apex, on the +green side
    expect(pts[12]!.equals(v(10, 0))).toBe(true);
  });

  it('a bulge larger than the radius makes the major arc', () => {
    const arc = arcFromBulge(v(0, 0), v(10, 0), 8, Vec3.Z)!;
    expect(arc.sweep).toBeGreaterThan(Math.PI);
    const pts = arcPoints(arc, 24);
    for (const p of pts) expect(p.distanceTo(arc.center)).toBeCloseTo(arc.radius);
    expect(pts.some((p) => p.equals(v(5, 8), 1e-2))).toBe(true);
  });

  it('a negative bulge goes to the other side', () => {
    const pts = arcPoints(arcFromBulge(v(0, 0), v(10, 0), -3, Vec3.Z)!, 12);
    expect(Math.min(...pts.map((p) => p.y))).toBeCloseTo(-3);
  });
});

describe('curves in the mesh', () => {
  it('a drawn circle is one face whose edges share a curve', () => {
    const mesh = new Mesh();
    const { curve } = circle(mesh, v(0, 0), 10);
    expect(mesh.validate()).toEqual([]);
    expect(mesh.faces.size).toBe(1);
    expect(mesh.curveEdges(curve)).toHaveLength(24);
    expect(mesh.curves.get(curve)?.radius).toBe(10);
  });

  it('curves survive a save/load round trip', () => {
    const mesh = new Mesh();
    const { curve } = circle(mesh, v(0, 0), 10);
    const copy = new Mesh();
    copy.load(mesh.toJSON());
    expect(copy.curveEdges(curve)).toHaveLength(24);
    expect(copy.curves.get(curve)?.center?.equals(v(0, 0))).toBe(true);
  });

  it('pulling a circle makes a cylinder with soft, smooth sides', () => {
    const mesh = new Mesh();
    const { curve } = circle(mesh, v(0, 0), 10);
    const disc = [...mesh.faces.values()][0]!;
    pushPull(mesh, disc, disc.normal.z < 0 ? -15 : 15);
    expect(mesh.validate()).toEqual([]);
    expect(isClosed(mesh)).toBe(true);
    expect(volume(mesh)).toBeCloseTo(polygonArea(10, 24) * 15);
    const vertical = [...mesh.edges.values()].filter((e) => Math.abs(e.direction.z) > 0.99);
    expect(vertical).toHaveLength(24);
    expect(vertical.every((e) => e.soft && e.smooth)).toBe(true);
    // The top circle is a curve of its own, centred 15 up.
    const top = [...mesh.edges.values()].find((e) => e.v0.pos.z > 14 && e.curve)!;
    expect(top.curve).not.toBe(curve);
    expect(mesh.curves.get(top.curve)?.center?.equals(v(0, 0, 15))).toBe(true);
  });

  it('a polygon extrusion keeps hard edges', () => {
    const mesh = new Mesh();
    const pts = circlePoints(v(0, 0), Vec3.Z, 10, 6);
    drawCurve(mesh, pts, true, { kind: 'polygon', center: v(0, 0), normal: Vec3.Z, radius: 10 });
    pushPull(mesh, [...mesh.faces.values()][0]!, -5);
    expect(isClosed(mesh)).toBe(true);
    expect([...mesh.edges.values()].some((e) => e.soft)).toBe(false);
  });

  it('a circle pushed through a block makes a round hole', () => {
    const mesh = new Mesh();
    drawPolyline(mesh, rect(-20, -20, 20, 20), true);
    pushPull(mesh, [...mesh.faces.values()][0]!, -10);
    circle(mesh, v(0, 0, 10), 5);
    const disc = [...mesh.faces.values()].find((f) => f.holes.length === 0 && f.outer.length === 24)!;
    pushPull(mesh, disc, -10);
    expect(mesh.validate()).toEqual([]);
    expect(isClosed(mesh)).toBe(true);
    expect(volume(mesh)).toBeCloseTo(40 * 40 * 10 - polygonArea(5, 24) * 10);
    expect([...mesh.edges.values()].filter((e) => e.soft)).toHaveLength(24);
  });

  it('moving a whole circle moves its center; bending it drops the center', () => {
    const mesh = new Mesh();
    const { curve } = circle(mesh, v(0, 0), 10);
    transformVertices(mesh, mesh.vertices.values(), translation(v(5, 0, 0)));
    expect(mesh.curves.get(curve)?.center?.equals(v(5, 0))).toBe(true);
    transformVertices(mesh, [[...mesh.vertices.values()][0]!], translation(v(0, 0, 3)));
    expect(mesh.curves.get(curve)?.center).toBeUndefined();
  });

  it('copying a circle gives the copy its own curve', () => {
    const mesh = new Mesh();
    const { curve } = circle(mesh, v(0, 0), 10);
    copyGeometry(mesh, [...mesh.faces.values()], [], translation(v(30, 0, 0)));
    const copies = new Set([...mesh.edges.values()].map((e) => e.curve));
    expect(copies.size).toBe(2);
    const other = [...copies].find((c) => c !== curve)!;
    expect(mesh.curves.get(other)?.center?.equals(v(30, 0))).toBe(true);
  });
});

describe('offsetFace', () => {
  it('offsets a rectangle inward, splitting it', () => {
    const mesh = new Mesh();
    drawPolyline(mesh, rect(0, 0, 20, 10), true);
    expect(offsetFace(mesh, [...mesh.faces.values()][0]!, 2)).toBe(true);
    expect(mesh.validate()).toEqual([]);
    expect([...mesh.faces.values()].map(area).sort((a, b) => a - b)).toEqual([16 * 6, 200 - 16 * 6]);
  });

  it('offsets outward, adding a ring around the face', () => {
    const mesh = new Mesh();
    drawPolyline(mesh, rect(0, 0, 20, 10), true);
    expect(offsetFace(mesh, [...mesh.faces.values()][0]!, -2)).toBe(true);
    expect(mesh.validate()).toEqual([]);
    expect([...mesh.faces.values()].map(area).sort((a, b) => a - b)).toEqual([24 * 14 - 200, 200]);
  });

  it('offsets an L-shape with a concave corner', () => {
    const mesh = new Mesh();
    drawPolyline(mesh, [v(0, 0), v(20, 0), v(20, 10), v(10, 10), v(10, 20), v(0, 20)], true);
    expect(offsetFace(mesh, [...mesh.faces.values()][0]!, 1)).toBe(true);
    expect(mesh.validate()).toEqual([]);
    const inner = [...mesh.faces.values()].find((f) => f.holes.length === 0)!;
    // L of 18 × 8 + 8 × 10 after shrinking by 1 all round.
    expect(area(inner)).toBeCloseTo(18 * 8 + 8 * 10);
  });

  it('a circle offsets to a smaller circle with the same center', () => {
    const mesh = new Mesh();
    const { curve } = circle(mesh, v(0, 0), 10);
    offsetFace(mesh, [...mesh.faces.values()][0]!, 3);
    const curves = [...new Set([...mesh.edges.values()].map((e) => e.curve))].filter((c) => c !== curve);
    expect(curves).toHaveLength(1);
    const info = mesh.curves.get(curves[0]!)!;
    expect(info.center?.equals(v(0, 0))).toBe(true);
    expect(info.radius).toBeLessThan(10);
  });

  it('refuses an offset that would turn the face inside out', () => {
    const mesh = new Mesh();
    drawPolyline(mesh, rect(0, 0, 20, 10), true);
    const before = JSON.stringify(mesh.toJSON());
    expect(offsetFace(mesh, [...mesh.faces.values()][0]!, 6)).toBe(false);
    expect(JSON.stringify(mesh.toJSON())).toBe(before);
  });
});

describe('scaling curves', () => {
  it('a uniformly scaled circle stays a circle with the new radius; a stretched one does not', async () => {
    const { scaling } = await import('./transform');
    const mesh = new Mesh();
    const { curve } = circle(mesh, v(0, 0), 10);
    transformVertices(mesh, mesh.vertices.values(), scaling(v(0, 0), new Vec3(2, 2, 2)));
    expect(mesh.curves.get(curve)?.radius).toBeCloseTo(20);
    transformVertices(mesh, mesh.vertices.values(), scaling(v(0, 0), new Vec3(2, 1, 1)));
    expect(mesh.curves.get(curve)?.center).toBeUndefined();
    expect(mesh.validate()).toEqual([]);
  });
});

describe('3-point arcs and pies', () => {
  const p = (x: number, y: number, z = 0) => new Vec3(x, y, z);

  it('finds the circle through three points and sweeps from the start past the middle to the end', () => {
    // Quarter circle of radius 10 around (5, 5): start (15, 5), through 45°, end (5, 15).
    const c = p(5, 5);
    const at = (deg: number) => c.add(p(10 * Math.cos((deg * Math.PI) / 180), 10 * Math.sin((deg * Math.PI) / 180)));
    const arc = arcThroughPoints(at(0), at(45), at(90))!;
    expect(arc.center.distanceTo(c)).toBeLessThan(1e-9);
    expect(arc.radius).toBeCloseTo(10, 9);
    expect(arc.sweep).toBeCloseTo(Math.PI / 2, 9);
    const pts = arcPoints(arc, 6);
    expect(pts[pts.length - 1]!.distanceTo(at(90))).toBeLessThan(1e-9);
    expect(pts.every((q) => Math.abs(q.distanceTo(c) - 10) < 1e-9)).toBe(true);
    expect(pts[3]!.distanceTo(at(45))).toBeLessThan(1e-9);
    // The long way round: middle point on the other side gives a 270° arc.
    const big = arcThroughPoints(at(0), at(200), at(90))!;
    expect(big.sweep).toBeCloseTo((3 * Math.PI) / 2, 9);
    expect(arcPoints(big, 12).every((q) => Math.abs(q.distanceTo(c) - 10) < 1e-9)).toBe(true);
    // Upright, in a vertical plane.
    const up = arcThroughPoints(p(0, 0, 0), p(0, 5, 5), p(0, 10, 0))!;
    expect(up.center.distanceTo(p(0, 5, 0))).toBeLessThan(1e-9);
    expect(up.sweep).toBeCloseTo(Math.PI, 9);
  });

  it('rejects collinear points', () => {
    expect(arcThroughPoints(p(0, 0), p(5, 0), p(10, 0))).toBeNull();
    expect(arcThroughPoints(p(0, 0), p(0, 0), p(10, 0))).toBeNull();
  });

  it('places the centre for a typed radius on the requested side', () => {
    const c1 = centerForRadius(p(0, 0), p(10, 0), 13, Vec3.Z, p(5, 100))!;
    expect(c1.distanceTo(p(5, 12))).toBeLessThan(1e-9);
    const c2 = centerForRadius(p(0, 0), p(10, 0), 13, Vec3.Z, p(5, -100))!;
    expect(c2.distanceTo(p(5, -12))).toBeLessThan(1e-9);
    expect(centerForRadius(p(0, 0), p(10, 0), 4, Vec3.Z, p(0, 0))).toBeNull();
  });

  it('a pie (arc plus both radii) closes into one sector face', () => {
    const mesh = new Mesh();
    const arc = arcAround(p(0, 0), p(10, 0), Vec3.Z, Math.PI / 3);
    const pts = arcPoints(arc, 8);
    drawCurve(mesh, pts, false, { kind: 'arc', center: arc.center, normal: arc.axis, radius: arc.radius });
    expect(mesh.faces.size).toBe(0);
    drawSegments(mesh, [[p(0, 0), arc.start], [arc.end, p(0, 0)]]);
    expect(mesh.faces.size).toBe(1);
    expect(mesh.validate()).toEqual([]);
    const face = [...mesh.faces.values()][0]!;
    expect(face.outer).toHaveLength(10);
  });
});

describe('tangent arcs', () => {
  it('the tangent bulge makes an arc that leaves the start along the edge', () => {
    const a = new Vec3(10, 0, 0);
    for (const [b, t] of [
      [new Vec3(20, 10, 0), new Vec3(1, 0, 0)],
      [new Vec3(10, 20, 0), new Vec3(1, 0, 0)], // half circle
      [new Vec3(5, 8, 0), new Vec3(1, 0, 0)], // more than half
      [new Vec3(20, -6, 0), new Vec3(0.6, 0.8, 0)],
    ] as const) {
      const bulge = tangentBulge(a, b, t, Vec3.Z)!;
      const arc = arcFromBulge(a, b, bulge, Vec3.Z)!;
      const pts = arcPoints(arc, 400);
      const heading = pts[1]!.sub(pts[0]!).normalize();
      expect(heading.dot(t)).toBeGreaterThan(0.9999);
      expect(pts[pts.length - 1]!.distanceTo(b)).toBeLessThan(1e-9);
    }
    expect(tangentBulge(a, new Vec3(20, 0, 0), new Vec3(1, 0, 0), Vec3.Z)).toBeNull(); // straight on
    expect(tangentBulge(a, new Vec3(20, 5, 0), new Vec3(0, 0, 1), Vec3.Z)).toBeNull(); // out of plane
  });
});

describe('end tangents and tangent circles', () => {
  const p = (x: number, y: number, z = 0) => new Vec3(x, y, z);

  it('an arc end gives the true tangent, a straight end its direction, a corner nothing', () => {
    const mesh = new Mesh();
    const arc = arcAround(p(0, 0), p(10, 0), Vec3.Z, Math.PI / 3);
    drawCurve(mesh, arcPoints(arc, 6), false, { kind: 'arc', center: arc.center, normal: arc.axis, radius: arc.radius });
    const end = mesh.vertexAt(arc.end)!;
    const t = endTangent(mesh, end)!;
    expect(t.curved).toBe(true);
    expect(t.dir.distanceTo(p(-Math.sin(Math.PI / 3), Math.cos(Math.PI / 3)))).toBeLessThan(1e-9);
    // At the other end it points back the way the arc came (out of the free end).
    const t0 = endTangent(mesh, mesh.vertexAt(arc.start)!)!;
    expect(t0.dir.distanceTo(p(0, -1))).toBeLessThan(1e-9);
    // A middle vertex is not a free end.
    expect(endTangent(mesh, mesh.vertexAt(arcPoints(arc, 6)[3]!)!)).toBeNull();
    const line = new Mesh();
    drawSegments(line, [[p(0, 0), p(3, 4)]]);
    const s = endTangent(line, line.vertexAt(p(3, 4))!)!;
    expect(s.curved).toBe(false);
    expect(s.dir.distanceTo(p(0.6, 0.8))).toBeLessThan(1e-9);
  });

  it('the tangent circle through a and m leaves a along t', () => {
    const a = p(10, 0);
    for (const [t, m] of [
      [p(0, 1), p(5, 8)],
      [p(0, 1), p(14, 3)],
      [p(0.6, 0.8), p(2, 9)],
    ] as const) {
      const c = tangentCircleCenter(a, t, m, Vec3.Z)!;
      expect(c.distanceTo(a)).toBeCloseTo(c.distanceTo(m), 9);
      expect(c.sub(a).dot(t)).toBeCloseTo(0, 9);
      // A 3-point arc through a, m and the point opposite a on that circle leaves a along ±t.
      const arc = arcThroughPoints(a, m, c.add(c.sub(a)))!;
      expect(arc.center.distanceTo(c)).toBeLessThan(1e-9);
      expect(Math.abs(arc.axis.cross(a.sub(arc.center)).normalize().dot(t))).toBeCloseTo(1, 9);
    }
    expect(tangentCircleCenter(a, p(0, 1), p(10, 20), Vec3.Z)).toBeNull(); // m on the tangent line
  });
});

describe('curve tangents without a stored centre (imported / distorted curves)', () => {
  const p = (x: number, y: number, z = 0) => new Vec3(x, y, z);
  const sixty = arcAround(p(0, 0), p(10, 0), Vec3.Z, Math.PI / 3);
  const trueTangent = p(-Math.sin(Math.PI / 3), Math.cos(Math.PI / 3)); // out of the 60° end

  it('fits the circle of a plain chain of edges at its free end', () => {
    const mesh = new Mesh();
    drawPolyline(mesh, arcPoints(sixty, 6), false); // just edges: no curve id
    const t = endTangent(mesh, mesh.vertexAt(sixty.end)!)!;
    expect(t.curved).toBe(true);
    expect(t.dir.distanceTo(trueTangent)).toBeLessThan(1e-9);
    expect(curveTangents(mesh, mesh.vertexAt(sixty.start)!)[0]!.distanceTo(p(0, -1))).toBeLessThan(1e-9);
  });

  it('a distorted curve (centre dropped) still gives the fitted tangent', () => {
    const mesh = new Mesh();
    const { curve } = drawCurve(mesh, arcPoints(sixty, 6), false, { kind: 'arc', center: sixty.center, normal: sixty.axis, radius: 10 });
    mesh.curves.set(curve, { kind: 'arc' });
    expect(curveTangents(mesh, mesh.vertexAt(sixty.end)!)[0]!.distanceTo(trueTangent)).toBeLessThan(1e-9);
  });

  it('works where an arc meets other edges, not only at a free end', () => {
    // A pie: the arc ends on the radii.
    const mesh = new Mesh();
    drawCurve(mesh, arcPoints(sixty, 6), false, { kind: 'arc', center: sixty.center, normal: sixty.axis, radius: 10 });
    drawSegments(mesh, [[p(0, 0), sixty.start], [sixty.end, p(0, 0)]]);
    const ts = curveTangents(mesh, mesh.vertexAt(sixty.end)!);
    expect(ts).toHaveLength(1);
    expect(ts[0]!.distanceTo(trueTangent)).toBeLessThan(1e-9);
    // Not at a middle point of the arc, nor at the pie's centre.
    expect(curveTangents(mesh, mesh.vertexAt(arcPoints(sixty, 6)[3]!)!)).toHaveLength(0);
    expect(curveTangents(mesh, mesh.vertexAt(p(0, 0))!)).toHaveLength(0);
  });

  it('finds the rim tangent of an imported (STL round-trip) part', () => {
    const src = new Model();
    src.transact('Pie', (m) => {
      drawCurve(m, arcPoints(sixty, 6), false, { kind: 'arc', center: sixty.center, normal: sixty.axis, radius: 10 });
      drawSegments(m, [[p(0, 0), sixty.start], [sixty.end, p(0, 0)]]);
      const f = [...m.faces.values()][0]!;
      pushPull(m, f, f.normal.z < 0 ? -4 : 4);
    });
    const mesh = new Mesh();
    buildFromTriangles(mesh, modelTriangles(src));
    expect([...mesh.edges.values()].every((e) => !e.curve)).toBe(true); // nothing remembers the arc
    for (const z of [0, 4]) {
      const ts = curveTangents(mesh, mesh.vertexAt(p(sixty.end.x, sixty.end.y, z))!);
      expect(ts).toHaveLength(1);
      expect(ts[0]!.distanceTo(trueTangent)).toBeLessThan(1e-6);
    }
    // The pie's straight corners are not curves.
    expect(curveTangents(mesh, mesh.vertexAt(p(0, 0, 4))!)).toHaveLength(0);
  });

  it('polygons, boxes and zig-zags are not curves', () => {
    const hex = new Mesh();
    drawPolyline(hex, circlePoints(p(0, 0), Vec3.Z, 10, 6).slice(0, 5), false);
    for (const v of hex.vertices.values()) expect(curveTangents(hex, v)).toHaveLength(0);
    const box = new Mesh();
    drawPolyline(box, rect(0, 0, 10, 10), true);
    pushPull(box, [...box.faces.values()][0]!, 5);
    for (const v of box.vertices.values()) expect(curveTangents(box, v)).toHaveLength(0);
    const zig = new Mesh();
    drawPolyline(zig, [p(0, 0), p(10, 1), p(20, 0), p(30, 1), p(40, 0)], false);
    for (const v of zig.vertices.values()) expect(curveTangents(zig, v)).toHaveLength(0);
    // Turning unevenly (sharp then gentle) isn't a circle either.
    const uneven = new Mesh();
    drawPolyline(uneven, [p(0, 0), p(10, 0), p(19, 4), p(27, 9)], false);
    expect(curveTangents(uneven, uneven.vertexAt(p(0, 0))!)).toHaveLength(0);
  });
});
