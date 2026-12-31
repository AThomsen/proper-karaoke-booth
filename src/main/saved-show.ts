import { detachShow, type ShowState } from '../domain/index';

/** The parsed form of the saved show, shared by host and guest writes. It is reused
 * only for the exact text in the database, so a rolled-back or outside write is
 * always parsed again. Returned states are shared: detach one before changing it. */
export class SavedShow {
  private current?: { value: string; state: ShowState };

  parse(value: string): ShowState {
    if (this.current?.value !== value) this.current = { value, state: JSON.parse(value) as ShowState };
    return this.current.state;
  }

  /** Serialize a state for saving and remember it without keeping the caller's mutable parts. */
  serialize(state: ShowState): string {
    const value = JSON.stringify(state);
    this.current = { value, state: detachShow(state) };
    return value;
  }
}
