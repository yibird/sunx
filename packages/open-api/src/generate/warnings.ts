/** 生成阶段 warning 去重收集器；保持首次出现顺序。 */
export class Warnings {
  readonly #items: string[] = [];
  readonly #seen = new Set<string>();

  add(message: string): void {
    if (this.#seen.has(message)) return;
    this.#seen.add(message);
    this.#items.push(message);
  }

  get items(): readonly string[] {
    return this.#items;
  }
}
