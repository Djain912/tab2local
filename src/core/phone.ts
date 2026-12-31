import { randomInt } from 'node:crypto';
import { getMeta, setMeta, sign, type Store } from './store.ts';

const MAX_WRONG = 5;
const WAIT_MS = 15 * 60 * 1000;

/** The user's other devices, which reach the review page through Tailscale Serve. */
export interface Phone {
  url: string;
  /** Changes with every new PIN, and signs out every device that used an older one. */
  made: number;
  pin: string;
  /** The Tailscale account that typed the PIN first. No other one gets in after that. */
  login: string | null;
  wrong: number;
  waitUntil: number;
}

export const getPhone = (store: Store): Phone | null => JSON.parse(getMeta(store, 'phone') ?? 'null');
const save = (store: Store, phone: Phone | null) => setMeta(store, 'phone', JSON.stringify(phone));
const hash = (store: Store, made: number, pin: string) => sign(store, `pin:${made}:${pin}`);

/** Turns phone review on, or makes a new PIN. */
export function createPin(store: Store, url: string): string {
  const pin = String(randomInt(1_000_000)).padStart(6, '0');
  const made = Date.now();
  save(store, { url, made, pin: hash(store, made, pin), login: null, wrong: 0, waitUntil: 0 });
  return pin;
}

export const forgetPhone = (store: Store) => save(store, null);

export function usePin(store: Store, phone: Phone, login: string, typed: string): 'right' | 'wrong' | 'wait' {
  const left = phone.waitUntil - Date.now();
  // More than the whole wait means that the clock of the computer was set back.
  if (left > 0 && left <= WAIT_MS) return 'wait';
  const isRight = hash(store, phone.made, typed.replace(/\D/g, '')) === phone.pin;
  const wrong = isRight ? 0 : phone.wrong + 1;
  const isTooMany = wrong >= MAX_WRONG;
  save(store, { ...phone, login: isRight ? login : phone.login, wrong: isTooMany ? 0 : wrong, waitUntil: isTooMany ? Date.now() + WAIT_MS : 0 });
  return isRight ? 'right' : 'wrong';
}
