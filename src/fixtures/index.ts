import type { Fixture, FixtureParams, FixtureScene } from '../core/fixture.ts';
import { dominoes } from './dominoes.ts';
import { invertedPyramid } from './invertedPyramid.ts';
import { pile } from './pile.ts';
import { pyramid } from './pyramid.ts';

/** Every fixture. Add one by writing a `Fixture` and listing it here. */
export const FIXTURES: readonly Fixture[] = [pyramid, invertedPyramid, pile, dominoes];

export function fixture(id: string): Fixture {
  const found = FIXTURES.find((f) => f.id === id);
  if (!found) throw new Error(`Unknown fixture "${id}". Known: ${FIXTURES.map((f) => f.id).join(', ')}`);
  return found;
}

export function resolveFixtureIds(spec: string): string[] {
  if (spec === 'all') return FIXTURES.map((f) => f.id);
  return spec.split(',').map((s) => fixture(s.trim()).id);
}

export function buildScene(id: string, params: Partial<FixtureParams> = {}): FixtureScene {
  const f = fixture(id);
  return f.build({ ...f.defaults, ...params });
}
