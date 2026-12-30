export class FieldConflict<T> extends Error {
  constructor(readonly other: T, message: string) {
    super(message);
  }
}

export type SaveField<T> = (value: T, base: T) => Promise<unknown>;

/** 一组同类字段。只保留还没存好的内容，面板卸载后重新打开也能接着编辑。 */
export class PendingFields<T> {
  private readonly active = new Map<string, Field<T>>();

  constructor(
    private readonly onError: (error: unknown) => void,
    private readonly onPending?: (dirty: boolean) => void,
  ) {}

  get size() { return this.active.size; }

  get conflict() {
    for (const [id, field] of this.active) if (field.state().status === "conflict") return id;
  }

  /** 作者删除了目标章节、卷或作品。停止重试，不让迟到的写入错误把队列重新打开。 */
  discard(id?: string) {
    for (const [key, field] of this.active) if (id === undefined || id === key) field.discard();
  }

  open(id: string, initial: T, save: SaveField<T>) {
    return this.active.get(id) ?? new Field(initial, save, this.onError, (field) => {
      if (field.state().status === "saved") {
        if (this.active.get(id) === field) this.active.delete(id);
      } else this.active.set(id, field);
      this.onPending?.(this.active.size > 0);
    });
  }

  async flush(include: (id: string) => boolean = () => true) {
    const writes = [...this.active].filter(([id]) => include(id)).map(([, field]) => field.flush());
    return (await Promise.all(writes)).every(Boolean);
  }
}

type State<T> = { value: T; status: "saved" | "dirty" | "error" | "conflict"; other?: T };

class Field<T> {
  private current: State<T>;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<boolean>;
  private unconfirmed?: { value: T };
  private closed = false;
  private listeners = new Set<() => void>();

  constructor(
    private saved: T,
    private readonly save: SaveField<T>,
    private readonly onError: (error: unknown) => void,
    private readonly track: (field: Field<T>) => void,
  ) {
    this.current = { value: saved, status: "saved" };
  }

  state = () => this.current;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(value: T, status: State<T>["status"], other?: T) {
    if (value === this.current.value && status === this.current.status && other === this.current.other) return;
    this.current = { value, status, other };
    this.track(this);
    for (const notify of this.listeners) notify();
  }

  /** 外面的值变了（比如模型刚写好摘要），手上没在编辑才跟随。 */
  receive(value: T) {
    if (this.current.status !== "saved") return;
    this.saved = value;
    this.update(value, "saved");
  }

  discard() {
    this.closed = true;
    clearTimeout(this.timer);
    this.update(this.saved, "saved");
  }

  change = (value: T) => {
    if (this.closed) return;
    if (this.current.status === "conflict") {
      this.update(value, "conflict", this.current.other);
      return;
    }
    this.update(value, "dirty");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), 800);
  };

  /** 允许在输入框中合并两份。明确选了本地修改，保存时也要再次核对刚看到的另一份。 */
  resolve = async (choice: "local" | "other") => {
    if (this.current.status !== "conflict" || this.current.other === undefined) return;
    this.saved = this.current.other;
    this.unconfirmed = undefined;
    if (choice === "other") this.update(this.saved, "saved");
    else {
      this.update(this.current.value, "dirty");
      await this.flush();
    }
  };

  /** 多处同时要求保存时共用同一条队列，等待期间的手改也要存完。 */
  flush = async (): Promise<boolean> => {
    clearTimeout(this.timer);
    if (this.running) return this.running;
    if (this.current.status === "saved") return true;
    if (this.current.status === "conflict") return false;
    this.running = this.drain();
    try {
      return await this.running;
    } finally {
      this.running = undefined;
    }
  };

  private async drain() {
    try {
      // 服务端可能已写入，只是响应丢了。撤销到保存前的值也需要再确认。
      while (!this.closed && (this.unconfirmed || this.current.value !== this.saved)) {
        const sending = this.current.value;
        const previous = this.unconfirmed;
        this.unconfirmed = { value: sending };
        try {
          await this.save(sending, this.saved);
        } catch (error) {
          // 上一份手改已存好，但网络中断时作者又改了。按服务器确认过的那一份继续补写。
          if (!(error instanceof FieldConflict) || !previous || JSON.stringify(previous.value) !== JSON.stringify(error.other)) throw error;
          this.saved = previous.value;
          this.unconfirmed = undefined;
          continue;
        }
        this.unconfirmed = undefined;
        this.saved = sending;
      }
      this.update(this.saved, "saved");
      return true;
    } catch (error) {
      if (this.closed) return true;
      if (error instanceof FieldConflict) this.update(this.current.value, "conflict", error.other);
      else this.update(this.current.value, "error");
      this.onError(error);
      return false;
    }
  }
}
