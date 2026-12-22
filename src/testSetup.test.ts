import { expect, it } from 'vitest';
import { drawPolyline } from './core/ops';
import { Mesh } from './core/Mesh';
import { Vec3 } from './core/math';

/** A row of `n` squares sharing edges. */
function row(n: number): Mesh {
  const mesh = new Mesh();
  for (let i = 0; i < n; i++) drawPolyline(mesh, [new Vec3(i, 0, 0), new Vec3(i + 1, 0, 0), new Vec3(i + 1, 1, 0), new Vec3(i, 1, 0)], true);
  return mesh;
}

it('a failed comparison of two meshes fails instead of freezing the run', () => {
  const [a, b] = [row(1), row(1)];
  expect(() => expect(a).toBe(b)).toThrow(/to be/);
  expect(() => expect([...a.vertices.values()]).toEqual([...b.vertices.values()])).toThrow(/deeply equal/);
  expect(a).toBe(a);
});
