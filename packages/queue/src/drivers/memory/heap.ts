export class MinHeap<T extends { heapIndex: number }> {
  readonly #items: T[] = [];
  readonly #compare: (left: T, right: T) => number;

  constructor(compare: (left: T, right: T) => number) {
    this.#compare = compare;
  }

  get size(): number {
    return this.#items.length;
  }

  peek(): T | undefined {
    return this.#items[0];
  }

  push(item: T): void {
    const index = this.#items.length;
    item.heapIndex = index;
    this.#items.push(item);
    this.#siftUp(index);
  }

  pop(): T | undefined {
    const items = this.#items;
    if (items.length === 0) return undefined;
    const top = items[0]!;
    top.heapIndex = -1;
    const last = items.pop()!;
    if (items.length > 0) {
      last.heapIndex = 0;
      items[0] = last;
      this.#siftDown(0);
    }
    return top;
  }

  removeAt(index: number): boolean {
    const items = this.#items;
    if (index < 0 || index >= items.length) return false;
    const target = items[index]!;
    target.heapIndex = -1;
    const last = items.pop()!;
    if (index < items.length) {
      last.heapIndex = index;
      items[index] = last;
      this.#siftUp(index);
      this.#siftDown(last.heapIndex);
    }
    return true;
  }

  #siftUp(index: number): void {
    const items = this.#items;
    const compare = this.#compare;
    const item = items[index]!;
    let current = index;
    while (current > 0) {
      const parentIndex = (current - 1) >>> 1;
      const parent = items[parentIndex]!;
      if (compare(item, parent) >= 0) break;
      items[current] = parent;
      parent.heapIndex = current;
      current = parentIndex;
    }
    items[current] = item;
    item.heapIndex = current;
  }

  #siftDown(index: number): void {
    const items = this.#items;
    const compare = this.#compare;
    const length = items.length;
    const item = items[index]!;
    let current = index;
    while (true) {
      const leftIndex = (current << 1) + 1;
      if (leftIndex >= length) break;
      const rightIndex = leftIndex + 1;
      let smallestIndex = leftIndex;
      if (rightIndex < length && compare(items[rightIndex]!, items[leftIndex]!) < 0) {
        smallestIndex = rightIndex;
      }
      const smallest = items[smallestIndex]!;
      if (compare(smallest, item) >= 0) break;
      items[current] = smallest;
      smallest.heapIndex = current;
      current = smallestIndex;
    }
    items[current] = item;
    item.heapIndex = current;
  }
}
