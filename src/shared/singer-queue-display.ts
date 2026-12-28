import type { AppearanceFont } from '../domain/appearance-font';
import type { BoothTheme } from '../domain/booth-workspace-settings';

export type SingerQueuePerson = { name: string; points?: number; songsSung?: number };
export type SingerQueueTurn = { singers: SingerQueuePerson[]; title: string; artist: string };
export type SingerQueueUpcoming = SingerQueueTurn & { position: number; status: 'queued' | 'preparing' | 'waiting' };
export type QueuePageDirection = -1 | 1;
export const QUEUE_DISPLAY_ACTIONS = ['open', 'close', 'toggle', 'move', 'toggleFullscreen', 'previousPage', 'nextPage'] as const;
export type QueueDisplayAction = typeof QUEUE_DISPLAY_ACTIONS[number];
export type QueueDisplayStatus = { visible: boolean; canMove: boolean; canPage: boolean; fullscreen: boolean; singerVisible: boolean };
export type QueueDisplayBridge = {
  status(): Promise<QueueDisplayStatus>;
  command(action: QueueDisplayAction): Promise<void>;
  onStatus(listener: (status: QueueDisplayStatus) => void): () => void;
};

/** Projection for a public screen. Credentials, local paths and internal IDs stay in main. */
export type SingerQueueDisplayState = {
  content: 'rotation' | 'all-singers';
  now: (SingerQueueTurn & { status: 'playing' | 'paused' }) | null;
  next: (SingerQueueTurn & { status: 'ready' | 'preparing' }) | null;
  upcoming: SingerQueueUpcoming[];
  upcomingCount: number;
  roster: SingerQueuePerson[];
  /** Absolute deadline for the next turn while a pause interval is scheduled. */
  nextStartsAtMs?: number;
  /** Length of the scheduled gap, when known, for progress rendering. */
  nextGapMs?: number;
  showPoints: boolean;
  showSongsSung: boolean;
  largeText: boolean;
  autoCycle: boolean;
  resetKey: number;
  boothName: string;
  logo: string | null;
  banner: { text: string; position: 'top' | 'bottom'; expiresAt: string } | null;
  roomQrUrl: string | null;
  theme: BoothTheme;
  fontFamily: AppearanceFont;
};
