/** Place each next catalogue item in the earliest available column, retaining DOM order. */
export function catalogueLayout(heights: number[], columns: number, width: number, columnGap: number, rowGap: number) {
  const columnWidth = (width - columnGap * (columns - 1)) / columns;
  const bottoms = Array<number>(columns).fill(0);
  const positions = heights.map(height => {
    let column = 0;
    for (let index = 1; index < columns; index++) if (bottoms[index]! < bottoms[column]!) column = index;
    const top = bottoms[column]!;
    bottoms[column] = top + height + rowGap;
    return { left: column * (columnWidth + columnGap), top };
  });
  return { positions, height: Math.max(0, ...bottoms) - (heights.length ? rowGap : 0) };
}
