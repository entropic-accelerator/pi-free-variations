/** Unicode-code-point bounds, like Python's string slices; memory stays bounded while output streams. */
export class HeadTail {
  private head: string[] = [];
  private tail: string[] = [];
  private count = 0;
  constructor(private readonly limit = 40_000) {}
  push(text: string): void {
    const chars = Array.from(text); this.count += chars.length;
    const headLimit = Math.floor(this.limit / 2);
    const needed = Math.max(0, headLimit - this.head.length);
    this.head.push(...chars.slice(0, needed));
    this.tail = [...this.tail, ...chars.slice(needed)].slice(-(this.limit - headLimit));
  }
  text(logPath: string): string {
    if (this.count <= this.limit) return this.head.join('') + this.tail.join('');
    return `${this.head.join('')}\n…[${this.count - this.limit} chars truncated; full output: ${logPath}]…\n${this.tail.join('')}`;
  }
}
