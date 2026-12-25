/** A program's printout kept at both ends: how it began and how it ended, which is where an error is. The middle is counted, not kept. */
export class Printout {
  private head = ''
  private tail = ''
  private left = 0
  constructor(private readonly max: number, private readonly headShare = 0.3) {}
  add(chunk: string): void {
    const headMax = Math.floor(this.max * this.headShare)
    if (this.head.length < headMax) {
      const take = headMax - this.head.length
      this.head += chunk.slice(0, take)
      chunk = chunk.slice(take)
    }
    if (!chunk) return
    this.tail += chunk
    const tailMax = this.max - headMax
    if (this.tail.length > tailMax) {
      this.left += this.tail.length - tailMax
      this.tail = this.tail.slice(-tailMax)
    }
  }
  text(): string {
    return this.left ? `${this.head}\n…[${this.left} characters in the middle left out]…\n${this.tail}` : this.head + this.tail
  }
}
