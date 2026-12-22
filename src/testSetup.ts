import { expect } from 'vitest';
import { Edge, Face, Mesh, Vertex } from './core/Mesh';
import { Model } from './core/Model';

// Model objects point at each other in cycles (vertex → edges → faces → vertices, all in
// Sets). When `toBe` fails on two of them, vitest deep-compares them to word its message,
// which takes exponential time: the run freezes, and no timeout can fire because the work
// is synchronous. They have identity, so comparing them by identity is what tests mean;
// compare `toJSON()` for contents. (`test.diff` in vite.config.ts keeps the printout short.)
const isModelObject = (x: unknown) =>
  x instanceof Mesh || x instanceof Vertex || x instanceof Edge || x instanceof Face || x instanceof Model;

expect.addEqualityTesters([
  // undefined = not ours, use the normal comparison.
  (a: unknown, b: unknown) => (isModelObject(a) && isModelObject(b) ? a === b : undefined),
]);
