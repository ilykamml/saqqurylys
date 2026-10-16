import assert from "node:assert/strict";
import test from "node:test";
import { catalogueLayout } from "./catalogue-layout";

test("short cards take the next item without waiting for a shared row or batch boundary", () => {
  const first = catalogueLayout([500, 200, 350], 3, 950, 25, 30);
  const extended = catalogueLayout([500, 200, 350, 180, 240, 100], 3, 950, 25, 30);
  assert.deepEqual(extended.positions.slice(0, 3), first.positions);
  assert.deepEqual(extended.positions[3], { left: 325, top: 230 });
  assert.deepEqual(extended.positions[4], { left: 650, top: 380 });
  assert.deepEqual(extended.positions[5], { left: 325, top: 440 });
  assert.equal(extended.height, 620);
  assert.deepEqual(extended.positions.map(position => position.top), [0, 0, 0, 230, 380, 440]);
});

test("resizing preserves input order and places every card once without overlap", () => {
  const heights = [500, 200, 350, 180, 240, 100, 430];
  for (const columns of [1, 2, 3]) {
    const layout = catalogueLayout(heights, columns, 900, 24, 30);
    assert.equal(layout.positions.length, heights.length);
    for (let index = 1; index < heights.length; index++) {
      const position = layout.positions[index]!;
      assert.ok(position.top >= layout.positions[index - 1]!.top);
      for (let previous = 0; previous < index; previous++) {
        const earlier = layout.positions[previous]!;
        if (earlier.left === position.left) assert.ok(position.top >= earlier.top + heights[previous]! + 30);
      }
    }
    assert.equal(layout.height, Math.max(...layout.positions.map((position, index) => position.top + heights[index]!)));
  }
  assert.deepEqual(catalogueLayout([], 3, 900, 24, 30), { positions: [], height: 0 });
});
