export type Handler<T> = (payload: T) => void;

export class SubscriptionManager<Events extends object> {
  private readonly handlers = new Map<keyof Events, Set<Handler<never>>>();

  on<K extends keyof Events>(type: K, handler: Handler<Events[K]>): () => void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(handler as Handler<never>);
    return () => {
      const current = this.handlers.get(type);
      if (!current) return;
      current.delete(handler as Handler<never>);
      if (current.size === 0) this.handlers.delete(type);
    };
  }

  emit<K extends keyof Events>(type: K, payload: Events[K]): void {
    const set = this.handlers.get(type);
    if (!set) return;
    for (const handler of [...set]) (handler as Handler<Events[K]>)(payload);
  }

  has<K extends keyof Events>(type: K): boolean {
    return (this.handlers.get(type)?.size ?? 0) > 0;
  }

  get size(): number {
    let n = 0;
    for (const set of this.handlers.values()) n += set.size;
    return n;
  }

  clear(): void {
    this.handlers.clear();
  }
}
